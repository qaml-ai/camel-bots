import { attachPictures, PictureReads } from "../discord/pictures.ts";
import type { PagePictures } from "../api/page-pictures.ts";
import { randomInt } from "node:crypto";
import type {
  AddToServerOptions, AuditEntry, CommandPermission, AuditLogOptions, AuthorizeLinkOptions, Invite, MemberListOptions, MemberPresence, ServerInfo, BanOptions, BotEvent, BotHost, BotManifest, ChannelEdit, ChannelInfo, ChannelOptions, ChannelPermissions, CloneOptions, ContentMessage, FetchOptions, FetchedMessage, GuildMember, GuildRole,
  EmojiOptions, PinListOptions, PinnedMessage, ScheduledEvent, ScheduledEventEdit, ScheduledEventOptions, ServerEmoji, ServerSticker, StickerOptions,
  ChannelKind, LayoutComponent, LayoutMedia, MessageButton, MessageDmButton, MessagePickerSelect, MessageRow, MessageSelect, ModerationOptions, OutgoingMessage, PermissionTarget, RoleEdit, RoleOptions, Snowflake, ThreadEdit, ThreadOptions,
} from "../types.ts";
import {
  ButtonStyle, CHANNEL_KINDS, USER_CONTEXT_ONLY, answeringOnly, avatarUrl, ComponentType, HostError, inUserContext, MessageFlags, PICKER_SELECTS, ValidationError, addresses, addressesOwnBot, ephemeralOf, isLayout, isSnowflake, parseCustomId,
  parseActivityButtonCustomId, parseDmButtonCustomId, parseEmoji, parseFormCustomId, splitContent, toDiscordMessage,
  type BotProfile, type DiscordMessagePayload,
} from "../discord/index.ts";
import {
  checkAuditLog, checkMemberList, checkBan, checkChannelEdit, checkChannelOptions, checkClone, checkFetch, checkMessageIds, checkModeration, checkNickname, checkPermissions, checkRoleEdit, checkRoleOptions, checkTarget, checkThreadEdit,
  checkThreadOptions, checkTimeout, channelListing, MANAGE_LIMITS, namedPermissions, pageCaller, requireCapability, snowflake, checkPinList,
} from "../discord/manage.ts";
import { TWITCH_NO_REPLY } from "./twitch.ts";
import { checkEmojiOptions, checkStickerOptions, emojiId, serverEmoji, serverSticker } from "../discord/expressions.ts";
import { STATUS_CODES, checkScheduledEvent, scheduledEvent } from "../discord/scheduled-events.ts";
import { AUTHORIZE_DATA_MAX } from "../discord/authorizations.ts";
import type { PreviewServerState, PreviewServerWrites } from "./preview-server.ts";
import { copyPermissions, type ServerCopy } from "./server-copy.ts";
import { DOES, hierarchyRefusal } from "../discord/host.ts";
import { COMMAND_PERMISSIONS } from "../types.ts";
import type { BotModal, ServerCommand } from "../types.ts";
import { serverCommandCaller, serverCommandPaths, type ServerCommandSet } from "../discord/server-commands.ts";
import { previewCommandChange, previewCommandLimiter, type PreviewCommandWriter } from "./preview-server-commands.ts";

/**
 * A previewed message as the bot wrote it, once checked as Discord's would be: its files by name, type and size (not
 * their bytes). Content and embeds, or a layout.
 */
export type PreviewMessage = Omit<ContentMessage, "files" | "layout"> & { layout?: LayoutComponent[]; files?: PreviewFileMeta[] };
/** A previewed message's file: its name, type and size, and once kept (PreviewFiles), where it is. */
export interface PreviewFileMeta { name: string; contentType: string; size: number; url?: string }

/** Where a preview's files are kept, to show (src/app/preview-files.ts): a file's URL. */
export type KeepFile = (file: { name: string; contentType: string; data: Uint8Array }) => Promise<string>;

/** What a previewed handler did on Discord, instead of doing it. */
export type PreviewAction =
  /** `channel`: where it went when not the test channels' own (a click on a message in a thread replies there). */
  | { type: "reply"; id: Snowflake; channel?: Snowflake; message: PreviewMessage }
  | { type: "send"; id: Snowflake; channel: Snowflake; message: PreviewMessage; warning?: string }
  | { type: "edit"; channel: Snowflake; messageId: Snowflake; message: PreviewMessage; warning?: string }
  | { type: "delete"; channel: Snowflake; messageId: Snowflake; warning?: string }
  | { type: "react"; channel: Snowflake; messageId: Snowflake; emoji: string; warning?: string }
  /** A turn its agent.send started, whose answer is a run of its own. */
  | { type: "agent"; agent: string; key: string; turn: string }
  /**
   * A thread, channel, permission, role or moderation change it asked for, which a preview only describes (`note`);
   * `name` is what a thread, channel or role it made is called (`thread “Ticket 1”`, `#tickets`, `@Verified`), for
   * what is sent there and what mentions it.
   */
  | { type: "discord"; id?: Snowflake; channel?: Snowflake; name?: string; note: string }
  | { type: "discord"; id: Snowflake; channel?: Snowflake; name?: string; note: string; message: PreviewMessage };

/** Plain #channel names in what people read, without code, URLs, mentions or colours. */
export function plainChannelMentions(text: string): string[] {
  let ticks = 0;
  const prose = text.split(/(`+)/).map(part => {
    if (/^`+$/.test(part)) {
      if (!ticks) ticks = part.length;
      else if (part.length === ticks) ticks = 0;
      return " ";
    }
    return ticks ? " " : part;
  }).join("").replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>]+|<(?:#|@|a?:)[^>]*>/giu, " ");
  const names = new Map<string, string>();
  for (const match of prose.matchAll(/(?<![\p{L}\p{N}_<&@/#])#([\p{L}\p{N}_-]+)/gu)) {
    const name = match[1]!;
    if (/^\p{N}+$/u.test(name) || /^(?:[a-f\d]{3}|[a-f\d]{4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(name) && /\d/.test(name)) continue;
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}

/** Only the message's readable text, including text nested in a layout. */
function messageText(message: PreviewMessage): string[] {
  const text = [message.content ?? ""];
  for (const embed of message.embeds ?? []) {
    const author = (embed as typeof embed & { author?: { name?: string } }).author;
    text.push(embed.title ?? "", embed.description ?? "", embed.footer?.text ?? "", author?.name ?? "");
    for (const field of embed.fields ?? []) text.push(field.name, field.value);
  }
  const layout = (components: LayoutComponent[]) => {
    for (const component of components) {
      if (component.type === "text") text.push(component.content);
      else if (component.type === "section") text.push(...[component.text].flat());
      else if (component.type === "container") layout(component.components);
    }
  };
  layout(message.layout ?? []);
  return text;
}

/** Names for copied channels and roles used by this run, before its messages are shown. */
export function copyNames(copy: ServerCopy, actions: readonly PreviewAction[]): PreviewAction[] {
  const names = new Map([
    ...copy.channels.map(channel => [channel.id, `#${channel.name}`] as const),
    ...copy.roles.filter(role => role.id !== copy.guild).map(role => [role.id, `@${role.name}`] as const),
  ]);
  const used = new Set<Snowflake>();
  for (const action of actions) {
    if (["send", "edit", "delete", "react", "reply"].includes(action.type) && "channel" in action && action.channel && names.has(action.channel)) used.add(action.channel);
    if ("message" in action) {
      for (const match of JSON.stringify(action.message).matchAll(/<(?:#|@&)(\d+)>/g)) {
        if (names.has(match[1]!)) used.add(match[1]!);
      }
    }
  }
  return [...used].map(id => ({ type: "discord", id, name: names.get(id)!, note: "" }));
}

/** The test channel's messages, read back for `fetchMessages` (src/app/dispatcher.ts reads them from its runs). */
export type PreviewHistory = (channel: Snowflake, options: FetchOptions & { limit: number }) => Promise<FetchedMessage[]>;

/** The test server's roles, besides @everyone and the ones a preview's handler makes: what listRoles gives. */
export const PREVIEW_ROLES: readonly GuildRole[] = Object.freeze([
  { id: "100000000000000011", name: "Moderator", color: 0x3498db, position: 2, hoist: true, mentionable: true, managed: false, permissions: ["manageMessages", "manageNicknames", "kick", "ban", "timeout"] },
  { id: "100000000000000012", name: "Member", color: 0, position: 1, hoist: false, mentionable: false, managed: false, permissions: [] },
  // PREVIEW_EVAL_ROLES=1, for scripts/builder-eval.ts only: the roles its tasks' people say their server has (greeter's
  // colours, tcustom's Booster). Read once, at load; production never sets it.
  ...(process.env.PREVIEW_EVAL_ROLES === "1" ? [
    { id: "100000000000000013", name: "red", color: 0xe74c3c, position: 3, hoist: false, mentionable: false, managed: false, permissions: [] },
    { id: "100000000000000014", name: "blue", color: 0x3498db, position: 4, hoist: false, mentionable: false, managed: false, permissions: [] },
    { id: "100000000000000015", name: "green", color: 0x2ecc71, position: 5, hoist: false, mentionable: false, managed: false, permissions: [] },
    { id: "100000000000000016", name: "Booster", color: 0xf47fff, position: 6, hoist: false, mentionable: false, managed: false, permissions: [] },
  ] : []),
]);

/** What everyone in the test server may do (@everyone's permissions): a new server's defaults. */
export const PREVIEW_EVERYONE: readonly CommandPermission[] = Object.freeze([
  "view", "send", "history", "react", "attach", "embed", "threads", "createThreads", "externalEmojis", "useCommands", "connect", "speak", "changeNickname",
] as const);

/** A message id for a message that was never sent: a snowflake for now, so it reads like one. */
/** An overwrite's permissions, said: "allowed view, send, denied attach". */
const allowed = (p: ChannelPermissions) =>
  [p.allow?.length ? `allowed ${p.allow.join(", ")}` : "", p.deny?.length ? `denied ${p.deny.join(", ")}` : ""].filter(Boolean).join(", ");

const fakeId = () => String(((BigInt(Date.now()) - 1420070400000n) << 22n) + BigInt(randomInt(4_194_304)));

/**
 * The Discord part of a preview's BotHost: messages are checked as the real host checks them (sizes, embeds,
 * components, namespaced custom ids) and recorded, never sent. Any channel is accepted (the preview has no guild, and
 * the builder sees what the bot tried), but as live, only the bot's own messages may be edited or deleted.
 */
type DiscordHost = BotHost["discord"];
/** What of the manifest a preview's host checks calls against. */
type PreviewManifest = Pick<BotManifest, "channels" | "history" | "moderation" | "roles" | "messages" | "manageChannels" | "manageRoles" | "modals" | "members" | "presence" | "audit" | "invites" | "joinServers" | "moveMembers"
  | "manageExpressions" | "pins" | "scheduledEvents" | "manageEvents" | "commands">;

export class RecordingDiscordHost implements DiscordHost {
  readonly actions: PreviewAction[] = [];
  /** The files the bot attached, with their bytes, by the message they are on: kept after the event (keep). */
  private readonly attached: Array<{ message: PreviewMessage; files: Array<{ name: string; contentType: string; data: Uint8Array }> }> = [];
  private readonly pictures?: Pick<PagePictures, "read">;
  private readonly pictureReads = new PictureReads();
  private readonly event: BotEvent;
  private readonly copy: ServerCopy | null;
  private readonly serverRoles: readonly GuildRole[];
  private readonly grant: string | undefined;
  private readonly copyChannels = new Map<Snowflake, ChannelInfo>();
  private readonly copyIds = new Set<Snowflake>();
  private readonly takenRoles = new Map<Snowflake, Set<Snowflake>>();
  private readonly saidChannels = new Set<string>();
  private responded = false;
  private readonly manifest: PreviewManifest;
  /** The test server's people (the person, Alex and Sam): what listMembers gives. */
  private readonly people: Array<{ id: Snowflake; name: string }>;
  /** Who owns the test server: the person (`owner`), whoever the event is from; else the first of its people. */
  private readonly owner: Snowflake | null;
  /** Owner DM attempts without messages, limited as live for this preview run. */
  private readonly ownerDms = new Map<Snowflake, number>();
  private readonly history: PreviewHistory | null;
  /** What notes call the test channel's channels and people (`#try`, `Alex`), and the channels made in this event. */
  private readonly labels: Map<Snowflake, string>;
  /** Whether the live bot may use a channel (one it is added to, or made): else its actions there carry a warning. */
  private readonly live: ((channel: Snowflake) => Promise<boolean>) | null;
  /** Whether an earlier run's message is a layout (sent as one, or edited into one): it can't be edited back. */
  private readonly sentLayout: ((messageId: Snowflake) => Promise<boolean>) | null;
  /** Whether an earlier run posted a message (the preview's ledger): the bot may edit and delete only its own. */
  private readonly sent: ((messageId: Snowflake) => Promise<boolean>) | null;
  /** The channels and roles the bot made: in this event, or an earlier run of its test data (`server`). */
  private readonly made = new Set<Snowflake>();
  /** Category links for children created during this event. */
  private readonly parents = new Map<Snowflake, Snowflake>();
  /** Explicit channel types for bot-created channels and temporary picks. */
  private readonly types = new Map<Snowflake, ChannelInfo["type"]>();
  /** The roles it made, for listRoles. */
  private readonly roles: GuildRole[] = [];
  /** The roles it gave people (by person), for fetchMember and listMembers. */
  private readonly memberRoles = new Map<Snowflake, Set<Snowflake>>();
  /** Where what it makes, gives and deletes is kept for its later runs (#225); none, this event's only. */
  private readonly writes: PreviewServerWrites | null;
  /** Where it warns of what it did other than asked, as the live host does (the run's logs). */
  private readonly warn: (message: string) => void;
  private readonly caught: ((kind: "caught_missing_channel" | "caught_plain_channel" | "caught_role_refused") => void) | undefined;
  /** The name line its DMs start with live (a shared-app bot's), or null. */
  private readonly dmLine: string | null;
  private readonly ownApp: boolean;
  private readonly commandPrefix: string;
  private readonly writeServerCommands: PreviewCommandWriter;
  private serverModals: ReadonlySet<string>;
  private serverCommandActions = 0;
  private readonly serverCommandNotes = new WeakSet<PreviewAction>();
  private readonly maxActions: number;
  constructor(event: BotEvent, options: {
    pictures?: Pick<PagePictures, "read">;
    manifest?: PreviewManifest; history?: PreviewHistory; labels?: Record<Snowflake, string>; people?: Array<{ id: Snowflake; name: string }>;
    /** The person whose preview it is: the test server's owner, in Alex's and Sam's events too. */
    owner?: Snowflake;
    copy?: ServerCopy;
    serverRoles?: readonly GuildRole[];
    channels?: ChannelInfo[];
    grant?: string;
    live?: (channel: Snowflake) => Promise<boolean>; sentLayout?: (messageId: Snowflake) => Promise<boolean>; sent?: (messageId: Snowflake) => Promise<boolean>;
    warn?: (message: string) => void;
    /** What a run on a copy caught, for the team's counts. */
    caught?: (kind: "caught_missing_channel" | "caught_plain_channel" | "caught_role_refused") => void;
    /** A shared-app bot's name line (src/discord/dm-line.ts): its DMs keep room for it, as live. */
    dmLine?: string;
    /** An own app's bot: its Chat in DMs buttons are plain ones, as live (validate.ts). */
    ownApp?: boolean;
    commandPrefix?: string;
    serverCommands?: PreviewCommandWriter;
    maxActionsPerEvent?: number;
    serverModalNames?: string[];
    /** What earlier runs of its test data made of the test server, and where this one's changes go. */
    server?: { state: PreviewServerState; writes: PreviewServerWrites };
  } = {}) {
    this.event = event;
    this.maxActions = options.maxActionsPerEvent ?? 200;
    this.pictures = options.pictures;
    this.copy = options.copy ?? null;
    this.serverRoles = this.copy?.roles ?? options.serverRoles ?? PREVIEW_ROLES;
    this.grant = options.grant;
    this.writes = options.server?.writes ?? null;
    this.warn = options.warn ?? (() => {});
    this.caught = options.caught;
    this.dmLine = options.dmLine ?? null;
    this.ownApp = options.ownApp === true;
    this.commandPrefix = this.ownApp ? "" : options.commandPrefix ?? "";
    this.serverModals = new Set(options.serverModalNames);
    const sets = new Map<string, ServerCommandSet>();
    this.writeServerCommands = options.serverCommands ?? (async (guild, kind, value) => {
      const result = previewCommandChange(sets.get(guild) ?? { commands: [], forms: {} }, kind, value, this.manifest, this.event.bot);
      if (result.changed) previewCommandLimiter.take(this.event.bot, guild);
      sets.set(guild, { commands: result.commands, forms: result.forms });
      return result;
    });
    this.live = options.live ?? null;
    this.sentLayout = options.sentLayout ?? null;
    this.sent = options.sent ?? null;
    this.manifest = options.manifest ?? {};
    this.history = options.history ?? null;
    this.labels = new Map(Object.entries(options.labels ?? {}));
    for (const channel of this.copy?.channels ?? []) {
      this.copyChannels.set(channel.id, channel);
      this.copyIds.add(channel.id);
      this.labels.set(channel.id, channel.type === "category" ? `category ${channel.name}`
        : channel.type === "voice" || channel.type === "stage" ? `voice channel ${channel.name}` : `#${channel.name}`);
    }
    for (const channel of options.channels ?? []) {
      this.types.set(channel.id, channel.type);
      this.labels.set(channel.id, `#${channel.name}`);
    }
    if (event.user) this.labels.set(event.user.id, event.user.name);
    const state = options.server?.state;
    for (const channel of state?.channels ?? []) {
      this.labels.set(channel.id, channel.label);
      if (channel.channel) this.made.add(channel.id);
      this.types.set(channel.id, channel.type ?? (channel.channel ? "text" : "thread"));
    }
    for (const role of state?.roles ?? []) {
      this.labels.set(role.id, `role ${role.name}`);
      this.made.add(role.id);
      // Kept before roles said their permissions: none.
      this.roles.push({ ...role, permissions: role.permissions ?? [] });
    }
    for (const [user, roles] of Object.entries(state?.members ?? {})) this.memberRoles.set(user, new Set(roles));
    for (const [user, roles] of Object.entries(state?.taken ?? {})) this.takenRoles.set(user, new Set(roles));
    const people = options.people ?? [];
    this.people = event.user && event.user.name && !people.some(p => p.id === event.user!.id) ? [{ id: event.user.id, name: event.user.name }, ...people] : people;
    this.owner = options.owner ?? this.people[0]?.id ?? null;
    // As live: through someone's own install (a `userInstall` command), every call but answering is refused.
    if (inUserContext(event)) return answeringOnly(this, ["keep", "voiceNote"]);
  }

  /**
   * A command's or component's response, for an agent turn's answer to stream into (as the live host gives it): once,
   * and only while the handler hasn't replied. Its writes reach the preview's run (PreviewRest), never Discord.
   */
  takeResponse(): { token: string; applicationId: Snowflake; ephemeral: boolean } | null {
    if (this.responded || (this.event.kind !== "command" && this.event.kind !== "interaction")) return null;
    this.responded = true;
    return { token: "preview", applicationId: "preview", ephemeral: !!this.event.interaction.ephemeral };
  }

  private saidSplit = false;

  /** `line`: a DM's name line, as live: content past what it leaves is shortened (with a warning), a layout refused. */
  private async message(message: OutgoingMessage | string, ephemeral: boolean, line: string | null = null, edit = false,
    channel: Snowflake | null = null): Promise<PreviewMessage> {
    let payload;
    try {
      message = await attachPictures(message, this.pictures, { bot: this.event.bot, guild: this.event.guild ?? "", preview: true }, this.warn,
        { targetGuild: this.pictureGuild(channel), reads: this.pictureReads });
      payload = toDiscordMessage(message, { bot: this.event.bot, allowEphemeral: ephemeral, edit, warn: this.warn, modals: new Set(Object.keys(this.manifest.modals ?? {})), serverModals: this.serverModals, ...(line ? { line } : {}), ...(this.ownApp ? { ownApp: true } : {}) }); }
    catch (error) { throw error instanceof ValidationError ? new HostError(`invalid message: ${error.message}`) : error; }
    const written = asWritten(payload);
    if (this.copy) {
      for (const text of messageText(written)) for (const name of plainChannelMentions(text)) {
        const key = name.toLowerCase();
        if (this.saidChannels.has(key)) continue;
        this.saidChannels.add(key);
        const channel = this.copy.channels.find(channel => ["text", "announcement", "forum", "media", "voice", "stage"].includes(channel.type) && channel.name.toLowerCase() === key);
        this.warn(channel ? `Says #${channel.name} as plain text: write <#${channel.id}> so it links.`
          : `Says #${name}, but ${this.copy.server.name} has no #${name} channel.`);
        this.caught?.(channel ? "caught_plain_channel" : "caught_missing_channel");
      }
    }
    if (payload.files?.length) this.attached.push({ message: written, files: payload.files });
    return written;
  }

  private pictureGuild(channel: Snowflake | null): Snowflake | null {
    if (channel === null || channel === this.event.channel || this.types.has(channel)) return this.event.guild;
    if (this.copyIds.has(channel)) return this.copy!.guild;
    return null;
  }

  /** Keep the files the bot attached (their bytes, where the panel can show them): each file's meta gets its URL. */
  async keep(keep: KeepFile) {
    for (const { message, files } of this.attached.splice(0)) {
      for (const [index, file] of files.entries()) {
        try { message.files![index].url = await keep(file); }
        catch (error) {
          // A limit of theirs (PreviewFiles' room) is counted there: the file shows by its name only.
          if ((error as { status?: number }).status !== 429) console.error(JSON.stringify({ type: "preview_file_keep_failed", bot: this.event.bot, error: (error as Error).message }));
        }
      }
    }
  }

  private channel(channel: unknown): Snowflake {
    if (!isSnowflake(channel)) throw new HostError("channel must be a Discord channel id");
    return channel;
  }

  /**
   * A channel id the code holds (not the test channel's, nor the event's, nor one this preview made) that the live bot
   * isn't added to: live, the host refuses it (notAddedMessage), so the preview says so rather than pass it quietly.
   */
  private async warning(channel: Snowflake): Promise<{ warning?: string }> {
    if (!this.live || (!this.copyIds.has(channel) && (channel === this.event.channel || this.labels.has(channel)))) return {};
    if (await this.live(channel).catch(() => true)) return {};
    return { warning: `the live bot isn't added to ${this.place(channel)} (nor is it the test channel's): if that is a real channel, this fails live until the bot is added there` };
  }

  /** Said once an event, as live. */
  private saySplit(message: OutgoingMessage | string, parts: unknown[]) {
    if (this.saidSplit) return;
    this.saidSplit = true;
    const content = typeof message === "string" ? message : (message as { content: string }).content;
    this.warn(`the message was ${content.length} characters: it went as ${parts.length} messages`);
  }

  async reply(_event: BotEvent, message: OutgoingMessage | string): Promise<{ id: Snowflake }> {
    // As live: plain content past Discord's limit goes as several messages.
    const parts = splitContent(message);
    if (parts) {
      this.saySplit(message, parts);
      const first = await this.reply(_event, parts[0]!);
      for (const part of parts.slice(1)) await this.reply(_event, part);
      return first;
    }
    if (this.event.kind === "feed") throw new HostError("a feed event has nothing to reply to; use ctx.discord.send(channel, message)");
    if (this.event.kind === "schedule") throw new HostError("a schedule has nothing to reply to; use ctx.discord.send(channel, message)");
    if (this.event.kind === "webhook") throw new HostError("a webhook has nothing to reply to; use ctx.discord.send(channel, message)");
    if (this.event.kind === "member") throw new HostError("a member event has nothing to reply to; use ctx.discord.send(channel, message) in one of the bot's channels");
    if (this.event.kind === "messageDeleted") throw new HostError("a deleted message has nothing to reply to; use ctx.discord.send(event.channel, message)");
    if (this.event.kind === "voice") throw new HostError("a voice event has nothing to reply to; use ctx.discord.send(channel, message) in one of the bot's channels");
    if (this.event.kind === "audit") throw new HostError("an audit log entry has nothing to reply to; use ctx.discord.send(channel, message) in one of the bot's channels");
    if (this.event.kind === "authorized") throw new HostError("an authorized event has nothing to reply to; DM them (ctx.discord.dm) or use ctx.discord.send(channel, message) in one of the bot's channels");
    if (this.event.kind === "twitch") throw new HostError(TWITCH_NO_REPLY);
    // As live: a message's ephemeral reply goes to its author as a DM (src/discord/host.ts), never to the channel.
    if ((this.event.kind === "message" || this.event.kind === "reaction" || this.event.kind === "messageEdited" || this.event.kind === "boost" || this.event.kind === "speech") && this.event.guild) {
      const asked = ephemeralOf(message);
      if (asked.ephemeral) return { id: await this.dmInstead("ctx.reply", asked.message) };
    }
    const id = fakeId();
    this.responded = true;
    const written = await this.message(message, this.event.kind !== "message", null, false, this.event.channel);
    // An ephemeral command's response is private, whatever the reply says (the edge deferred it privately).
    if ((this.event.kind === "command" || this.event.kind === "interaction") && this.event.interaction.ephemeral) written.ephemeral = true;
    // A reply goes to the event's channel: said when that's not one of the test channels (a thread the bot made).
    const where = this.event.channel && !this.labels.get(this.event.channel)?.startsWith("#") ? { channel: this.event.channel } : {};
    this.actions.push({ type: "reply", id, ...where, message: written });
    return { id };
  }

  async send(channel: Snowflake, message: OutgoingMessage | string): Promise<{ id: Snowflake }> {
    const parts = splitContent(message);
    if (parts) {
      this.saySplit(message, parts);
      const first = await this.send(channel, parts[0]!);
      for (const part of parts.slice(1)) await this.send(channel, part);
      return first;
    }
    const target = this.channel(channel);
    // As live: ephemeral in the event's own channel is the command's private reply, or the author's DM.
    const asked = ephemeralOf(message);
    if (asked.ephemeral && target === this.event.channel && this.event.guild) {
      if (this.event.kind === "command" || this.event.kind === "interaction") {
        this.warn("ctx.discord.send: the ephemeral message in the command's own channel went as its private reply (ctx.reply sends one)");
        return { id: (await this.reply(this.event, message)).id };
      }
      if (this.event.kind === "message" || this.event.kind === "reaction" || this.event.kind === "messageEdited" || this.event.kind === "boost" || this.event.kind === "speech") return { id: await this.dmInstead("ctx.discord.send", asked.message) };
    }
    const id = fakeId();
    this.actions.push({ type: "send", id, channel: target, message: await this.message(message, false, null, false, target), ...await this.warning(target) });
    return { id };
  }

  async edit(channel: Snowflake, messageId: Snowflake, message: OutgoingMessage | string) {
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    const target = this.channel(channel);
    if (!this.componentMessage(target, messageId) && inUserContext(this.event)) throw new HostError(`edit: ${USER_CONTEXT_ONLY}`);
    if (!await this.own(target, messageId)) throw new HostError("a bot can only edit its own messages");
    const written = await this.message(message, false, null, true, target);
    if (!written.layout && await this.isLayout(messageId)) {
      throw new HostError("Discord refuses this edit: that message is a layout (sent with `layout`, or edited into one), and a layout message can't go back to content and embeds. Edit it with `layout` too");
    }
    this.actions.push({ type: "edit", channel: target, messageId, message: written, ...await this.warning(target) });
  }

  /** Whether a message is a layout: one of this event's, or an earlier run's. */
  private async isLayout(messageId: Snowflake): Promise<boolean> {
    const here = this.actions.some(action => ((action.type === "reply" || action.type === "send") && action.id === messageId || action.type === "edit" && action.messageId === messageId) && action.message.layout);
    return here || (await this.sentLayout?.(messageId).catch(() => false) ?? false);
  }

  /**
   * Whether a message is the bot's own, as the live host decides (src/discord/host.ts): a component's message in its
   * channel, or one it posted (this event's, or an earlier run's). A person's message, or one the preview never saw, isn't.
   */
  private async own(channel: Snowflake, messageId: Snowflake): Promise<boolean> {
    const e = this.event;
    if (this.componentMessage(channel, messageId)) return true;
    if (this.actions.some(action => action.type === "reply" && action.id === messageId && channel === e.channel || action.type === "send" && action.id === messageId && action.channel === channel)) return true;
    return await this.sent?.(messageId).catch(() => false) ?? false;
  }

  /** Whether it is the message the event's component is on (the bot's own, as live). */
  private componentMessage(channel: Snowflake, messageId: Snowflake): boolean {
    const e = this.event;
    return e.kind === "interaction" && e.message?.id === messageId && channel === e.channel;
  }

  async delete(channel: Snowflake, messageId: Snowflake) {
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    const target = this.channel(channel);
    if (!this.componentMessage(target, messageId) && inUserContext(this.event)) throw new HostError(`delete: ${USER_CONTEXT_ONLY}`);
    if (!await this.own(target, messageId)) throw new HostError("a bot can only delete its own messages");
    this.actions.push({ type: "delete", channel: target, messageId, ...await this.warning(target) });
  }

  // Anyone's messages and DMs (`messages`): checked as live, then a delete is done in the test channel, and a DM described.

  async deleteMessage(channel: Snowflake, messageId: Snowflake, options: ModerationOptions) {
    requireCapability(this.manifest, "messages", "deleteMessage");
    const id = snowflake(messageId, "messageId");
    checkModeration(options);
    const target = this.channel(channel);
    this.actions.push({ type: "delete", channel: target, messageId: id, ...await this.warning(target) });
  }

  async deleteMessages(channel: Snowflake, messageIds: Snowflake[], options: ModerationOptions) {
    requireCapability(this.manifest, "messages", "deleteMessages");
    const ids = checkMessageIds(messageIds);
    checkModeration(options);
    const target = this.channel(channel);
    const warning = await this.warning(target);
    for (const messageId of ids) this.actions.push({ type: "delete", channel: target, messageId, ...warning });
  }

  /** A message's ephemeral reply, as live: a DM to the person the event is from, with a warning in the run's logs. */
  private async dmInstead(call: string, message: OutgoingMessage | string): Promise<Snowflake> {
    const written = await this.message(message, false, this.dmLine);
    const id = fakeId();
    const who = this.event.user ? this.person(this.event.user.id) : "the user";
    this.note(`Sent ${who} a DM instead: ephemeral is only for replies to commands and components${written.content ? `: “${written.content.length > 200 ? `${written.content.slice(0, 200)}…` : written.content}”` : ""}`, { id, ...(written.files?.some(file => file.name.startsWith("pic_")) ? { message: written } : {}) });
    this.warn(`${call}: ephemeral is only for replies to commands and interactions, so this message went to ${who} as a DM instead of the channel`);
    return id;
  }

  async dm(user: Snowflake, message: OutgoingMessage | string, options: { guild?: Snowflake } = {}) {
    // As live: the person of a Chat in DMs click (dmOpened) asked for the DM, so no `messages: true` for them.
    const e = this.event;
    let ownerDm = false;
    if (!this.manifest.messages && !(e.kind === "interaction" && e.dmOpened && e.user.id === user)) {
      const guild = options.guild === undefined ? e.guild : snowflake(options.guild, "guild");
      ownerDm = !!guild && (await this.getServer(guild).catch(() => null))?.owner === user;
      if (!ownerDm) requireCapability(this.manifest, "messages", "dm");
    }
    const who = this.person(snowflake(user, "user"));
    if (ownerDm) {
      const last = this.ownerDms.get(user);
      if (last !== undefined && last > Date.now() - 600_000) throw new HostError("the owner was already DMed in the last 10 minutes; try again later");
      this.ownerDms.set(user, Date.now());
    }
    const written = await this.message(message, false, this.dmLine);
    const id = fakeId();
    this.note(`Sent ${who} a DM${written.content ? `: “${written.content.length > 200 ? `${written.content.slice(0, 200)}…` : written.content}”` : ""}`, { id, ...(written.files?.some(file => file.name.startsWith("pic_")) ? { message: written } : {}) });
    return { id };
  }

  async react(channel: Snowflake, messageId: Snowflake, emoji: string) {
    if (!isSnowflake(messageId)) throw new HostError("messageId must be a Discord message id");
    try { parseEmoji(emoji); } catch (error) { throw new HostError((error as Error).message); }
    const target = this.channel(channel);
    this.actions.push({ type: "react", channel: target, messageId, emoji, ...await this.warning(target) });
  }

  // Threads and channels: checked as the live host checks them (manage.ts), then described, never made. A preview
  // has no server, so any channel is the bot's, but the test channels (testChannel).

  /** What ctx.voice would have done live, said (a preview joins nothing). */
  voiceNote(note: string, channel?: Snowflake) {
    this.note(note, channel ? { channel } : {});
  }

  /** What ctx.twitch would have changed live (a follow), noted. */
  twitchNote(note: string) {
    this.note(note);
  }

  private note(note: string, fields: { id?: Snowflake; channel?: Snowflake; name?: string; message?: PreviewMessage } = {}) {
    this.actions.push({ type: "discord", ...fields, note: `${note} (a preview changes nothing in Discord)` });
  }

  /** Keep a change for later runs; failing that, this run still did it. */
  private async remember(write: (writes: PreviewServerWrites) => Promise<void>) {
    if (!this.writes) return;
    try { await write(this.writes); }
    catch (error) { console.error(JSON.stringify({ type: "preview_server_write_failed", bot: this.event.bot, error: (error as Error).message })); }
  }

  private place(id: Snowflake) { return this.labels.get(id) ?? `channel ${id}`; }
  private person(id: Snowflake) { return this.labels.get(id) ?? `user ${id}`; }

  private peopleIn(members: Snowflake[], roles: Snowflake[] = []) {
    const who = [...members.map(id => this.person(id)), ...roles.map(id => `role ${id}`)];
    return who.length ? ` for ${who.join(", ")}` : "";
  }

  async createThread(channel: Snowflake, options: ThreadOptions) {
    requireCapability(this.manifest, "channels", "createThread");
    const parent = snowflake(channel, "channel");
    const opts = checkThreadOptions(options);
    const id = fakeId();
    this.labels.set(id, `thread “${opts.name}”`);
    this.types.set(id, "thread");
    this.note(`Made a ${opts.private ? "private" : "public"} thread “${opts.name}” in ${this.place(parent)}${this.peopleIn(opts.members)}`, { id, channel: parent, name: this.place(id) });
    await this.remember(writes => writes.channel({ id, label: this.place(id), channel: false }));
    return { id };
  }

  async createChannel(options: ChannelOptions) {
    requireCapability(this.manifest, "channels", "createChannel");
    const opts = checkChannelOptions(options);
    const id = fakeId();
    const own = opts.permissions.map(entry => `${"user" in entry ? this.person(entry.user) : this.role(entry.role)} ${allowed(entry.permissions) || "none"}`);
    const what = opts.type === "text" ? "channel" : opts.type === "category" ? "category" : `${opts.type} channel`;
    const label = `${opts.type === "text" ? "#" : ""}${opts.name}`;
    this.note(`Made a ${opts.private ? "private" : "public"} ${what} ${label}${this.peopleIn(opts.members, opts.roles)}${own.length ? `; ${own.join("; ")}` : ""}`, { id, name: label });
    this.labels.set(id, label);
    this.made.add(id);
    this.types.set(id, opts.type);
    if (opts.category) this.parents.set(id, opts.category);
    await this.remember(writes => writes.channel({ id, label, channel: true, type: opts.type }));
    return { id };
  }

  /**
   * A thread's members, as live; a channel's only with `roles` (its overwrite), and only one made here: the test
   * channel's own are refused.
   */
  private thread(channel: Snowflake, call: string) {
    const where = snowflake(channel, "channel");
    const label = this.labels.get(where);
    if (label?.startsWith("#") && !(this.manifest.roles && this.made.has(where))) {
      throw new HostError(`ctx.discord.${call} takes a thread, or a channel the bot made when the manifest has \`roles: true\` too. Without it, a channel's members are set when it is made: ` +
        "use a private thread (createThread), or recreate the channel with its members");
    }
    return where;
  }

  async addMember(channel: Snowflake, user: Snowflake) {
    requireCapability(this.manifest, "channels", "addMember");
    this.thread(channel, "addMember");
    this.note(`Added ${this.person(snowflake(user, "user"))} to ${this.place(snowflake(channel, "channel"))}`, { channel });
  }

  async removeMember(channel: Snowflake, user: Snowflake) {
    requireCapability(this.manifest, "channels", "removeMember");
    this.thread(channel, "removeMember");
    this.note(`Removed ${this.person(snowflake(user, "user"))} from ${this.place(snowflake(channel, "channel"))}`, { channel });
  }

  /**
   * The test channels (`#try`, `#general`): the live bot's own channels, which it didn't make, so the live host refuses
   * them where it takes only what the bot made. An id the preview doesn't know may be one an earlier run made: allowed.
   */
  private testChannel(id: Snowflake) { return !!this.labels.get(id)?.startsWith("#") && !this.made.has(id); }

  async editThread(thread: Snowflake, edit: ThreadEdit) {
    requireCapability(this.manifest, "channels", "editThread");
    const where = snowflake(thread, "thread");
    const changes = checkThreadEdit(edit);
    if (this.labels.get(where)?.startsWith("#")) throw new HostError("ctx.discord.editThread takes a thread in the bot's channels (or in one it made)");
    const said = [changes.name !== undefined ? `renamed it “${changes.name}”` : "", changes.archived !== undefined ? (changes.archived ? "archived it" : "reopened it") : "", changes.locked !== undefined ? (changes.locked ? "locked it" : "unlocked it") : ""].filter(Boolean);
    this.note(`${this.place(where)}: ${said.join(", ")}`, { channel: where });
  }

  async deleteChannel(channel: Snowflake, options: ModerationOptions = {}) {
    if (!this.manifest.manageChannels) requireCapability(this.manifest, "channels", "deleteChannel");
    const where = snowflake(channel, "channel");
    const checked = checkModeration(options);
    if (!this.manifest.manageChannels && this.testChannel(where)) {
      throw new HostError("ctx.discord.deleteChannel takes a channel the bot made (createChannel); any channel in its servers needs `manageChannels: true` in the bot's manifest");
    }
    this.note(`Deleted ${this.place(where)}${this.why(checked)}`, { channel });
    if (this.made.delete(where)) await this.remember(writes => writes.channelGone(where));
  }

  async setPermissions(channel: Snowflake, target: PermissionTarget, permissions: ChannelPermissions | null, options: ModerationOptions = {}) {
    if (!this.manifest.manageChannels) {
      requireCapability(this.manifest, "channels", "setPermissions");
      requireCapability(this.manifest, "roles", "setPermissions");
    }
    const where = snowflake(channel, "channel");
    if (!this.manifest.manageChannels && this.testChannel(where)) {
      throw new HostError("ctx.discord.setPermissions takes a channel the bot made (createChannel); any channel in its servers needs `manageChannels: true` in the bot's manifest");
    }
    const who = checkTarget(target);
    const bits = checkPermissions(permissions);
    const checked = checkModeration(options);
    const everyone = "role" in who && who.role === (this.copy?.guild ?? this.event.guild);
    if (everyone && !this.manifest.manageChannels) throw new HostError("@everyone's permissions are the server's to set, not a bot's");
    const name = "user" in who ? this.person(who.user) : everyone ? "@everyone" : this.role(who.role);
    this.note(bits ? `Set ${name}'s permissions in ${this.place(where)}: ${allowed(bits.permissions) || "none"}${this.why(checked)}` : `Removed ${name}'s permissions in ${this.place(where)}${this.why(checked)}`, { channel: where });
  }

  // Any channel (`manageChannels`; one made here with `channels`): checked as live, then described, never done.

  private manageable(channel: Snowflake, call: string) {
    const where = snowflake(channel, "channel");
    if (!this.manifest.manageChannels && !(this.manifest.channels && this.made.has(where))) requireCapability(this.manifest, "manageChannels", call);
    return where;
  }

  /** What kind of channel a test server's id is (its text and voice channels, and the ones made here), or null: none. */
  private channelType(id: Snowflake): ChannelInfo["type"] | null {
    const copied = this.copyChannels.get(id);
    if (copied) return copied.type;
    const made = this.types.get(id);
    if (made) return made;
    const label = this.labels.get(id);
    return label?.startsWith("#") ? "text" : label?.startsWith("voice channel ") ? "voice" : null;
  }

  /**
   * A test server's channel (#try, #general, the voice channels Lounge and Games, or one made here) with nothing set.
   * Any other id is no channel here: refused as live refuses one the bot can't see, but a real channel the live bot is
   * added to, which the preview can't read, comes back as a stand-in text channel with a warning.
   */
  async getChannel(channel: Snowflake): Promise<ChannelInfo> {
    requireCapability(this.manifest, ["channels", "manageChannels"], "getChannel");
    const id = snowflake(channel, "channel");
    const copied = this.copyChannels.get(id);
    if (copied) return { ...copied };
    let type = this.channelType(id);
    if (!type) {
      if (!this.live || !(await this.live(id).catch(() => false))) {
        throw new HostError(`that channel doesn't exist: ${id} isn't a channel of the test server (#try, #general, voice channels Lounge and Games, or one the bot made)`);
      }
      this.warn(`getChannel(${id}): a real channel the live bot is added to; a preview can't read it, so this is a stand-in text channel`);
      type = "text";
    }
    return this.channelInfo(id, type);
  }

  /** A test server's channel with nothing set, as getChannel and listChannels give it. */
  private channelInfo(id: Snowflake, type: ChannelInfo["type"], position = 0): ChannelInfo {
    const label = this.labels.get(id) ?? "";
    const name = label.startsWith("#") ? label.slice(1) : label.startsWith("voice channel ") ? label.slice("voice channel ".length)
      : label.startsWith("thread “") ? label.slice("thread “".length, -1) : label || "channel";
    return {
      id, guild: this.copy?.guild ?? this.event.guild ?? "100000000000000000", name, type, topic: null, category: this.parents.get(id) ?? null,
      slowmode: 0, nsfw: false, position, overwrites: [],
    };
  }

  /** The test server's channels (#try, #general, voice channels Lounge and Games) and those the bot made, as live lists them. */
  async listChannels(guild: Snowflake | null): Promise<ChannelInfo[]> {
    if (guild !== undefined && guild !== null) snowflake(guild, "guild");
    const ids = [...new Set([...this.labels.keys(), ...this.types.keys()])];
    const listed = ids.flatMap(id => {
      if (this.copyIds.has(id)) return [];
      const type = this.channelType(id);
      return type && type !== "thread" ? [{ id, type }] : [];
    });
    if (this.copy) {
      const start = Math.max(-1, ...this.copy.channels.map(channel => channel.position)) + 1;
      return channelListing([...this.copy.channels, ...listed.map(({ id, type }, position) => this.channelInfo(id, type, start + position))]);
    }
    return channelListing(listed.map(({ id, type }, position) => this.channelInfo(id, type, position)));
  }

  async editChannel(channel: Snowflake, edit: ChannelEdit, options: ModerationOptions = {}) {
    const where = this.manageable(channel, "editChannel");
    const body = checkChannelEdit(edit);
    const checked = checkModeration(options);
    const said = [
      body.name !== undefined ? `renamed it #${body.name}` : "", body.topic !== undefined ? (body.topic ? `set its topic “${body.topic}”` : "cleared its topic") : "",
      body.rate_limit_per_user !== undefined ? (body.rate_limit_per_user ? `slowmode ${body.rate_limit_per_user} s` : "slowmode off") : "",
      body.nsfw !== undefined ? (body.nsfw ? "marked it age-restricted" : "unmarked it age-restricted") : "",
      body.parent_id !== undefined ? (body.parent_id ? `moved it to category ${body.parent_id}` : "took it out of its category") : "",
      body.position !== undefined ? `moved it to position ${body.position}` : "",
    ].filter(Boolean);
    this.note(`${this.place(where)}: ${said.join(", ")}${this.why(checked)}`, { channel: where });
  }

  private everyone(call: string, channel: Snowflake, done: string, options: ModerationOptions) {
    if (!this.manifest.manageChannels && !this.manifest.roles) requireCapability(this.manifest, "manageChannels", call);
    const where = this.manageable(channel, call);
    this.note(`${done} ${this.place(where)} for @everyone${this.why(checkModeration(options))}`, { channel: where });
  }

  async lockChannel(channel: Snowflake, options: ModerationOptions = {}) { this.everyone("lockChannel", channel, "Locked", options); }
  async unlockChannel(channel: Snowflake, options: ModerationOptions = {}) { this.everyone("unlockChannel", channel, "Unlocked", options); }
  async hideChannel(channel: Snowflake, options: ModerationOptions = {}) { this.everyone("hideChannel", channel, "Hid", options); }
  async unhideChannel(channel: Snowflake, options: ModerationOptions = {}) { this.everyone("unhideChannel", channel, "Unhid", options); }

  async cloneChannel(channel: Snowflake, options: CloneOptions = {}) {
    requireCapability(this.manifest, "manageChannels", "cloneChannel");
    const where = snowflake(channel, "channel");
    const opts = checkClone(options);
    const label = this.labels.get(where);
    const name = opts.name ?? (label?.startsWith("#") ? label.slice(1) : "channel");
    const id = fakeId();
    this.note(`Copied ${this.place(where)} as #${name}, with its settings and permissions (not its messages)${this.why(opts)}`, { id, channel: where, name: `#${name}` });
    this.labels.set(id, `#${name}`);
    this.made.add(id);
    const type = this.channelType(where) ?? "text";
    this.types.set(id, type);
    await this.remember(writes => writes.channel({ id, label: `#${name}`, channel: true, type }));
    return { id };
  }

  // Moderation and roles: checked as live (manage.ts), then described, never done. The test server is any server.

  private role(id: Snowflake) {
    const known = this.serverRoles.find(role => role.id === id);
    return this.labels.get(id) ?? (known ? `role ${known.name}` : `role ${id}`);
  }
  /** A test server role (PREVIEW_ROLES): not the bot's, so editRole and deleteRole refuse it as live, unless `manageRoles`. */
  private ownRole(role: unknown, call: "editRole" | "deleteRole") {
    requireCapability(this.manifest, ["roles", "manageRoles"], call);
    const id = snowflake(role, "role");
    if (this.manifest.manageRoles) {
      if (id === (this.copy?.guild ?? this.event.guild)) throw new HostError("@everyone can't be edited or deleted by a bot: its permissions are the server's to set");
      this.copyRole(id, call);
      return id;
    }
    if (this.serverRoles.some(known => known.id === id)) {
      throw new HostError(`ctx.discord.${call} takes a role the bot made (createRole); any role in its servers needs \`manageRoles: true\` in the bot's manifest (give and take roles with addRole and removeRole)`);
    }
    return id;
  }
  private copyRole(id: Snowflake, call: "addRole" | "removeRole" | "editRole" | "deleteRole") {
    const role = this.copy?.roles.find(role => role.id === id);
    if (role && (role.managed || role.position >= (this.copy?.botRole?.position ?? 0))) {
      if (role.position >= (this.copy?.botRole?.position ?? 0)) this.caught?.("caught_role_refused");
      throw new HostError(hierarchyRefusal(DOES[call], "Manage Roles", this.grant));
    }
  }
  private why(options: ModerationOptions) { return options.reason ? ` (reason: ${options.reason})` : ""; }

  async kick(guild: Snowflake, user: Snowflake, options: ModerationOptions) {
    requireCapability(this.manifest, "moderation", "kick");
    snowflake(guild, "guild");
    const checked = checkModeration(options);
    this.note(`Kicked ${this.person(snowflake(user, "user"))} from the server${this.why(checked)}`);
  }

  async ban(guild: Snowflake, user: Snowflake, options: BanOptions) {
    requireCapability(this.manifest, "moderation", "ban");
    snowflake(guild, "guild");
    const checked = checkBan(options);
    this.note(`Banned ${this.person(snowflake(user, "user"))} from the server${checked.deleteMessageSeconds ? `, deleting their messages from the last ${checked.deleteMessageSeconds} s` : ""}${this.why(checked)}`);
  }

  async unban(guild: Snowflake, user: Snowflake, options: ModerationOptions) {
    requireCapability(this.manifest, "moderation", "unban");
    snowflake(guild, "guild");
    const checked = checkModeration(options);
    this.note(`Unbanned ${this.person(snowflake(user, "user"))}${this.why(checked)}`);
  }

  async timeout(guild: Snowflake, user: Snowflake, until: number | string | null, options: ModerationOptions) {
    requireCapability(this.manifest, "moderation", "timeout");
    snowflake(guild, "guild");
    const checked = checkModeration(options);
    const end = checkTimeout(until);
    const who = this.person(snowflake(user, "user"));
    this.note(end ? `Timed out ${who} until ${end}${this.why(checked)}` : `Lifted ${who}'s timeout${this.why(checked)}`);
  }

  async setNickname(guild: Snowflake, user: Snowflake, nick: string | null, options: ModerationOptions) {
    requireCapability(this.manifest, "moderation", "setNickname");
    snowflake(guild, "guild");
    const checked = checkModeration(options);
    const name = checkNickname(nick);
    const who = this.person(snowflake(user, "user"));
    this.note(name ? `Renamed ${who} “${name}”${this.why(checked)}` : `Reset ${who}'s nickname${this.why(checked)}`);
  }

  async addRole(guild: Snowflake, user: Snowflake, role: Snowflake, options: ModerationOptions) {
    requireCapability(this.manifest, "roles", "addRole");
    snowflake(guild, "guild");
    const checked = checkModeration(options);
    if (role === guild) throw new HostError("everyone has @everyone: it can't be given or taken");
    const [who, what] = [snowflake(user, "user"), snowflake(role, "role")];
    this.copyRole(what, "addRole");
    this.takenRoles.get(who)?.delete(what);
    this.note(`Gave ${this.role(what)} to ${this.person(who)}${this.why(checked)}`);
    this.memberRoles.set(who, (this.memberRoles.get(who) ?? new Set()).add(what));
    await this.remember(writes => writes.member(who, what, true));
  }

  async removeRole(guild: Snowflake, user: Snowflake, role: Snowflake, options: ModerationOptions) {
    requireCapability(this.manifest, "roles", "removeRole");
    snowflake(guild, "guild");
    const checked = checkModeration(options);
    if (role === guild) throw new HostError("everyone has @everyone: it can't be given or taken");
    const [who, what] = [snowflake(user, "user"), snowflake(role, "role")];
    this.copyRole(what, "removeRole");
    this.note(`Took ${this.role(what)} from ${this.person(who)}${this.why(checked)}`);
    this.memberRoles.get(who)?.delete(what);
    if (this.copy && who === this.owner && this.copy.ownerRoles?.includes(what)) {
      this.takenRoles.set(who, (this.takenRoles.get(who) ?? new Set()).add(what));
      await this.remember(async writes => { await writes.taken?.(who, what, true); });
    } else await this.remember(writes => writes.member(who, what, false));
  }

  async createRole(options: RoleOptions) {
    requireCapability(this.manifest, "roles", "createRole");
    const { name, body } = checkRoleOptions(options);
    const id = fakeId();
    this.labels.set(id, `role ${name}`);
    this.made.add(id);
    const made: GuildRole = { id, name, color: body.color ?? 0, position: this.copy ? Math.max((this.copy.botRole?.position ?? 0) - 1, 0) : PREVIEW_ROLES.length + this.roles.length + 1, hoist: body.hoist === true, mentionable: body.mentionable === true, managed: false,
      permissions: namedPermissions(BigInt(body.permissions ?? "0")) };
    this.roles.push(made);
    this.note(`Made role ${name}${options.permissions?.length ? ` (${options.permissions.join(", ")})` : ""}`, { id, name: `@${name}` });
    await this.remember(writes => writes.role(made));
    return { id };
  }

  async editRole(role: Snowflake, edit: RoleEdit) {
    const id = this.ownRole(role, "editRole");
    const { body, position } = checkRoleEdit(edit);
    this.note(`Edited ${this.role(id)}: ${[...Object.keys(body), ...(position !== undefined ? [`position ${position}`] : [])].join(", ")}`, { id });
    const made = this.roles.find(role => role.id === id);
    if (made) {
      if (typeof body.name === "string") this.labels.set(id, `role ${made.name = body.name}`);
      if (typeof body.color === "number") made.color = body.color;
      if (typeof body.hoist === "boolean") made.hoist = body.hoist;
      if (typeof body.mentionable === "boolean") made.mentionable = body.mentionable;
      if (typeof body.permissions === "string") made.permissions = namedPermissions(BigInt(body.permissions));
      if (position !== undefined) {
        if (this.copy) made.position = Math.min(Math.max(position, 0), Math.max((this.copy.botRole?.position ?? 0) - 1, 0));
        else this.moveRole(made, position);
      }
      // A move shifts the roles it made between, so each is kept.
      for (const role of position !== undefined && !this.copy ? this.roles : [made]) await this.remember(writes => writes.role(role));
    }
  }

  /**
   * A role it made, moved to `position` as Discord moves one: the roles from there to its old place shift a step to make
   * room. The test server's own roles stay below the bot's (it can't place one above its own role either).
   */
  private moveRole(made: GuildRole, position: number) {
    const others = this.roles.filter(role => role !== made);
    const floor = PREVIEW_ROLES.length + 1, top = PREVIEW_ROLES.length + this.roles.length;
    const to = Math.min(Math.max(position, floor), top);
    const order = others.sort((a, b) => a.position - b.position);
    order.splice(to - floor, 0, made);
    order.forEach((role, index) => { role.position = floor + index; });
  }

  async deleteRole(role: Snowflake) {
    const id = this.ownRole(role, "deleteRole");
    this.note(`Deleted ${this.role(id)}`, { id });
    const index = this.roles.findIndex(made => made.id === id);
    if (index >= 0) this.roles.splice(index, 1);
    this.made.delete(id);
    for (const roles of this.memberRoles.values()) roles.delete(id);
    await this.remember(writes => writes.roleGone(id));
  }

  /** The test server's roles (PREVIEW_ROLES), the ones the bot made (in any run of its test data), and @everyone. */
  async listRoles(guild: Snowflake) {
    requireCapability(this.manifest, ["roles", "moderation"], "listRoles");
    const id = snowflake(guild, "guild");
    const everyone: GuildRole = { id, name: "@everyone", color: 0, position: 0, hoist: false, mentionable: false, managed: false, permissions: [...PREVIEW_EVERYONE] };
    return [...this.roles, ...this.serverRoles, ...(this.copy ? [] : [everyone])].sort((a, b) => b.position - a.position);
  }

  /** The preview app's role sits above the sample roles. */
  async botRole(guild?: Snowflake) {
    requireCapability(this.manifest, ["roles", "moderation"], "botRole");
    if (guild) snowflake(guild, "guild");
    return this.copy ? this.copy.botRole : { id: "100000000000000010", name: "camel", position: 10 };
  }

  async getRole(guild: Snowflake | undefined, role: Snowflake): Promise<{ id: Snowflake; name: string; mentionable: boolean; managed: boolean } | null> {
    const where = guild === undefined ? this.copy?.guild ?? this.event.guild : snowflake(guild, "guild");
    if (!where) throw new HostError("ctx.discord.getRole: pass the server (this event has none)");
    const id = snowflake(role, "role");
    if (id === where) return { id, name: "@everyone", mentionable: false, managed: false };
    const found = [...this.roles, ...this.serverRoles].find(item => item.id === id);
    return found ? { id: found.id, name: found.name, mentionable: found.mentionable, managed: found.managed } : null;
  }

  /** A test person (or anyone): in the server a month, with the roles the bot gave them. */
  async fetchMember(guild: Snowflake, user: Snowflake): Promise<GuildMember> {
    snowflake(guild, "guild");
    const id = snowflake(user, "user");
    return { id, name: this.person(id), avatar: avatarUrl({ id }), bot: false, roles: this.rolesOf(id), joinedAt: Date.now() - 30 * 86_400_000 };
  }

  /**
   * A test person's permissions: the server's owner (the person) has all of them; Alex and Sam @everyone's
   * (PREVIEW_EVERYONE) and their roles' (those the bot gave them). The test server's channels set nothing of their own.
   * As live, a page call reads its own caller's in its own server with no flag. Live, a channel other than the call's
   * also passes a public link's consent (pageCallChannel); the test server is no public-link server, so here it passes.
   */
  async memberPermissions(guild: Snowflake, user: Snowflake, channel: Snowflake | null): Promise<CommandPermission[]> {
    if (!pageCaller(this.event, guild, user)) requireCapability(this.manifest, ["roles", "moderation"], "memberPermissions");
    snowflake(guild, "guild");
    const id = snowflake(user, "user");
    if (channel !== null && channel !== undefined && !this.channelType(snowflake(channel, "channel"))) {
      throw new HostError(`that channel doesn't exist: ${channel} isn't a channel of the test server (#try, #general, voice channels Lounge and Games, or one the bot made)`);
    }
    if (this.copy) return copyPermissions({ ...this.copy, roles: [...this.copy.roles, ...this.roles] }, this.rolesOf(id), id);
    // The person owns the test server in Alex's and Sam's events too (`this.owner`): their event's user comes first among the people.
    const owner = this.owner;
    const roles = [...this.serverRoles, ...this.roles].filter(role => this.rolesOf(id).includes(role.id));
    const has = new Set<CommandPermission>([...PREVIEW_EVERYONE, ...roles.flatMap(role => role.permissions)]);
    if (id === owner || has.has("administrator")) return [...COMMAND_PERMISSIONS];
    return COMMAND_PERMISSIONS.filter(name => has.has(name));
  }

  private rolesOf(user: Snowflake): Snowflake[] {
    const given = [...this.memberRoles.get(user) ?? []];
    return this.copy && user === this.owner
      ? [...new Set([...(this.copy.ownerRoles ?? []).filter(role => !this.takenRoles.get(user)?.has(role)), ...given])]
      : given;
  }

  /**
   * The test server, as getServer gives a server: its people, no boosts. Its system channel (where welcome bots post) is
   * its first test channel, in every event: a member event has no channel of its own (#308).
   */
  async getServer(guild: Snowflake | null): Promise<ServerInfo> {
    const id = guild === undefined || guild === null ? (this.copy?.guild ?? this.event.guild ?? "") : snowflake(guild, "guild");
    if (!id) throw new HostError("ctx.discord.getServer: pass the server (this event has none)");
    if (this.copy) return { ...this.copy.server };
    const systemChannel = [...this.labels.keys()].find(channel => this.testChannel(channel)) ?? this.event.channel ?? null;
    // Its owner counts as a member when the event is someone else's (their name isn't known here).
    const members = this.people.length + (this.owner && !this.people.some(p => p.id === this.owner) ? 1 : 0);
    return { id, name: "Test server", icon: null, owner: this.owner ?? id, members, online: members, boosts: 0, level: 0, systemChannel, createdAt: Date.now() - 365 * 86_400_000 };
  }

  /** The test server's people, by id, as Discord pages them. */
  async listMembers(guild: Snowflake | null, options: MemberListOptions): Promise<GuildMember[]> {
    requireCapability(this.manifest, "members", "listMembers");
    if (guild !== undefined && guild !== null) snowflake(guild, "guild");
    const query = checkMemberList(options);
    const after = query.after ? BigInt(query.after) : -1n;
    return this.people.filter(p => BigInt(p.id) > after).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)).slice(0, query.limit)
      .map(p => ({ id: p.id, name: p.name, avatar: avatarUrl(p), bot: false, roles: this.rolesOf(p.id), joinedAt: Date.now() - 30 * 86_400_000 }));
  }

  /** The test server's people are online with no status (anyone else offline), as their presence event says otherwise. */
  async getPresence(user: Snowflake, guild: Snowflake | null): Promise<MemberPresence> {
    requireCapability(this.manifest, "presence", "getPresence");
    const id = snowflake(user, "user");
    if (guild !== undefined && guild !== null) snowflake(guild, "guild");
    if (this.event.kind === "presence" && this.event.user?.id === id) return this.event.presence;
    return this.people.some(p => p.id === id) ? { status: "online", customStatus: null, activities: [] } : { status: "offline", customStatus: null, activities: [] };
  }

  /** One invite of the person's, used twice. */
  async listInvites(guild: Snowflake | null): Promise<Invite[]> {
    requireCapability(this.manifest, "invites", "listInvites");
    if (guild !== undefined && guild !== null) snowflake(guild, "guild");
    const now = Date.now();
    return [{ code: "testinv", inviter: this.owner, channel: this.event.channel ?? null, uses: 2, maxUses: 0, expiresAt: null, createdAt: now - 7 * 86_400_000 }];
  }

  /** Described, never done: the member moved to one of the test server's voice channels, or disconnected. */
  async moveMember(guild: Snowflake, user: Snowflake, channel: Snowflake | null, options: ModerationOptions = {}) {
    requireCapability(this.manifest, "moveMembers", "moveMember");
    snowflake(guild, "guild");
    const checked = checkModeration(options);
    const who = this.person(snowflake(user, "user"));
    if (channel === null || channel === undefined) {
      this.note(`Disconnected ${who} from voice${this.why(checked)}`);
      return;
    }
    const to = snowflake(channel, "channel");
    const type = this.channelType(to);
    if (type !== "voice" && type !== "stage") throw new HostError("ctx.discord.moveMember takes a voice or stage channel of that server (null disconnects them): the test server's are Lounge and Games");
    this.note(`Moved ${who} to ${this.place(to)}${this.why(checked)}`, { channel: to });
  }

  /** Recorded and kept in the preview generation, using the same rights and validation as live. */
  async setServerCommands(commands: ServerCommand[]): Promise<string[]> {
    this.takeServerCommandAction();
    const { guild } = serverCommandCaller(this.event, "setServerCommands");
    const result = await this.writeServerCommands(guild, "commands", commands);
    const paths = serverCommandPaths(result.commands, this.commandPrefix);
    if (result.changed) {
      this.note(paths.length ? `Set this server's commands: ${paths.join(", ")}` : "Removed this server's page commands");
      this.serverCommandNotes.add(this.actions.at(-1)!);
    }
    return paths;
  }

  async setServerForms(forms: Record<string, BotModal>): Promise<void> {
    this.takeServerCommandAction();
    const { guild } = serverCommandCaller(this.event, "setServerForms");
    const result = await this.writeServerCommands(guild, "forms", forms);
    const names = Object.keys(result.forms);
    this.serverModals = new Set(names);
    if (result.changed) {
      this.note(names.length ? `Set this server's forms: ${names.join(", ")}` : "Removed this server's page forms");
      this.serverCommandNotes.add(this.actions.at(-1)!);
    }
  }

  private takeServerCommandAction(): void {
    const recorded = this.actions.filter(action => !this.serverCommandNotes.has(action)).length;
    if (++this.serverCommandActions + recorded > this.maxActions) throw new HostError(`a handler can make at most ${this.maxActions} Discord actions per event`);
  }

  /** Described, never done: live, its own app leaves the server, or on the camel app this bot alone is removed from it. */
  async leaveServer(guild: Snowflake): Promise<{ left: boolean }> {
    snowflake(guild, "guild");
    this.note(this.ownApp ? "Left the server (live, the bot's app leaves it)" : "Left the server (live, this bot is removed from it; the camel app stays for the server's other bots)");
    return { left: true };
  }

  /**
   * A link that looks like the live one (Discord's screen for the bot's own app), but goes nowhere: a preview of the
   * `authorized` event (preview kind "authorized") is how to try what follows. Live it needs the bot's own app.
   */
  async authorizeLink(options: AuthorizeLinkOptions = {}): Promise<{ url: string }> {
    requireCapability({ joinServers: this.manifest.joinServers === true }, "joinServers", "authorizeLink");
    const data = options?.data;
    if (data !== undefined && (typeof data !== "string" || data.length > AUTHORIZE_DATA_MAX)) throw new HostError(`authorizeLink: data must be a string of at most ${AUTHORIZE_DATA_MAX} characters`);
    if (!this.ownApp) this.warn("authorizeLink works live only for a bot under its own Discord app: on the camel app it throws");
    const url = new URL("https://discord.com/oauth2/authorize");
    url.search = new URLSearchParams({ client_id: "preview", response_type: "code", scope: "identify guilds.join", state: "preview" }).toString();
    this.note(`Made an authorize link${data ? ` (data "${data}")` : ""}`);
    return { url: url.toString() };
  }

  /** Recorded, never done: the test server's people count as having authorized it (live, only who did). */
  async addToServer(guild: Snowflake, user: Snowflake, options: AddToServerOptions = {}): Promise<{ added: boolean }> {
    requireCapability({ joinServers: this.manifest.joinServers === true }, "joinServers", "addToServer");
    snowflake(guild, "guild");
    const who = snowflake(user, "user");
    const roles = options?.roles ?? [];
    if (!Array.isArray(roles) || roles.length > MANAGE_LIMITS.joinRoles) throw new HostError(`addToServer: roles must be at most ${MANAGE_LIMITS.joinRoles} role ids`);
    for (const role of roles) snowflake(role, "role");
    if (roles.length) requireCapability(this.manifest, "roles", "addToServer with roles");
    const checked = checkModeration({ ...(options?.reason !== undefined ? { reason: options.reason } : {}) });
    if (!this.ownApp) this.warn("addToServer works live only for a bot under its own Discord app: on the camel app it throws");
    this.note(`Added ${this.person(who)} to the server${roles.length ? ` with ${roles.length} role${roles.length > 1 ? "s" : ""}` : ""} (live: only someone who authorized it)${this.why(checked)}`);
    return { added: true };
  }

  /** The test server's audit log: empty but for a preview's audit event, which made its own entry. */
  async fetchAuditLog(guild: Snowflake | null, options: AuditLogOptions): Promise<AuditEntry[]> {
    requireCapability(this.manifest, "audit", "fetchAuditLog");
    if (guild !== undefined && guild !== null) snowflake(guild, "guild");
    const query = checkAuditLog(options);
    const own = this.event.kind === "audit" ? [this.event.entry] : [];
    return own.filter(entry => (query.type === undefined || entry.type === query.type) && (!query.user || entry.user === query.user)).slice(0, query.limit);
  }

  // Pins, emojis, stickers and scheduled events: checked as live (the image's bytes too), then described, never done.
  // What the bot made or pinned in this event is what the lists give back.

  /** Pinned in this event, by message: when. */
  private readonly pins = new Map<Snowflake, number>();
  private readonly emojis: ServerEmoji[] = [];
  private readonly stickers: ServerSticker[] = [];
  private readonly events: ScheduledEvent[] = [];

  private async pinning(call: "pin" | "unpin", channel: Snowflake, messageId: Snowflake, options: ModerationOptions) {
    requireCapability(this.manifest, "pins", call);
    const target = this.channel(channel);
    const id = snowflake(messageId, "messageId");
    const checked = checkModeration(options);
    const { warning } = await this.warning(target);
    if (warning) this.warn(warning);
    if (call === "pin") this.pins.set(id, Date.now());
    else this.pins.delete(id);
    this.note(`${call === "pin" ? "Pinned" : "Unpinned"} message ${id} in ${this.place(target)}${this.why(checked)}`, { channel: target });
  }
  async pin(channel: Snowflake, messageId: Snowflake, options: ModerationOptions = {}) { await this.pinning("pin", channel, messageId, options); }
  async unpin(channel: Snowflake, messageId: Snowflake, options: ModerationOptions = {}) { await this.pinning("unpin", channel, messageId, options); }

  /** The test channel's messages this event pinned, newest pinned first. */
  async listPins(channel: Snowflake, options: PinListOptions): Promise<PinnedMessage[]> {
    requireCapability(this.manifest, ["pins", "history"], "listPins");
    const where = this.channel(channel);
    const query = checkPinList(options);
    if (!this.pins.size || !this.history) return [];
    const before = query.before ? Date.parse(query.before) : Infinity;
    const messages = await this.history(where, { limit: 100 });
    return messages.flatMap(message => { const at = this.pins.get(message.id); return at !== undefined && at < before ? [{ ...message, pinnedAt: at }] : []; })
      .sort((a, b) => b.pinnedAt - a.pinnedAt).slice(0, query.limit);
  }

  async listEmojis(guild: Snowflake | null): Promise<ServerEmoji[]> {
    if (guild !== undefined && guild !== null) snowflake(guild, "guild");
    return [...this.emojis];
  }

  async createEmoji(options: EmojiOptions): Promise<ServerEmoji> {
    requireCapability(this.manifest, "manageExpressions", "createEmoji");
    const { name, image, roles } = checkEmojiOptions(options);
    const made = serverEmoji({ id: fakeId(), name, animated: image.startsWith("data:image/gif"), roles }, true);
    this.emojis.push(made);
    this.note(`Made emoji :${name}:${roles.length ? ` for ${roles.map(role => this.role(role)).join(", ")}` : ""}`, { id: made.id });
    return made;
  }

  async deleteEmoji(emoji: Snowflake, options: ModerationOptions = {}) {
    requireCapability(this.manifest, "manageExpressions", "deleteEmoji");
    const id = emojiId(emoji);
    const checked = checkModeration(options);
    const at = this.emojis.findIndex(made => made.id === id);
    this.note(`Deleted emoji ${at >= 0 ? `:${this.emojis[at]!.name}:` : id}${this.why(checked)}`, { id });
    if (at >= 0) this.emojis.splice(at, 1);
  }

  async listStickers(guild: Snowflake | null): Promise<ServerSticker[]> {
    if (guild !== undefined && guild !== null) snowflake(guild, "guild");
    return [...this.stickers];
  }

  async createSticker(options: StickerOptions): Promise<ServerSticker> {
    requireCapability(this.manifest, "manageExpressions", "createSticker");
    const { name, tags, description, file } = checkStickerOptions(options);
    const made = serverSticker({ id: fakeId(), name, tags, description, format_type: file.contentType === "image/gif" ? 4 : 1 }, true);
    this.stickers.push(made);
    this.note(`Made sticker “${name}” (${tags})`, { id: made.id });
    return made;
  }

  async deleteSticker(sticker: Snowflake, options: ModerationOptions = {}) {
    requireCapability(this.manifest, "manageExpressions", "deleteSticker");
    const id = snowflake(sticker, "sticker");
    const checked = checkModeration(options);
    const at = this.stickers.findIndex(made => made.id === id);
    this.note(`Deleted sticker ${at >= 0 ? `“${this.stickers[at]!.name}”` : id}${this.why(checked)}`, { id });
    if (at >= 0) this.stickers.splice(at, 1);
  }

  async listScheduledEvents(guild: Snowflake | null): Promise<ScheduledEvent[]> {
    if (guild !== undefined && guild !== null) snowflake(guild, "guild");
    return [...this.events].sort((a, b) => a.start - b.start);
  }

  private eventSaid(event: Pick<ScheduledEvent, "name" | "start" | "channel" | "location">) {
    return `“${event.name}” on ${new Date(event.start).toISOString().slice(0, 16).replace("T", " ")} UTC ${event.channel ? `in ${this.place(event.channel)}` : `at ${event.location}`}`;
  }

  async createScheduledEvent(options: ScheduledEventOptions): Promise<ScheduledEvent> {
    requireCapability(this.manifest, ["scheduledEvents", "manageEvents"], "createScheduledEvent");
    const checked = checkScheduledEvent(options, true);
    const guild = checked.guild ?? this.event.guild ?? "100000000000000000";
    const id = fakeId();
    const made = scheduledEvent({
      id, guild_id: guild, channel_id: checked.channel ?? null, name: checked.name!, description: checked.description ?? null, status: 1, entity_type: checked.channel ? 2 : 3,
      scheduled_start_time: new Date(checked.start!).toISOString(), scheduled_end_time: checked.end ? new Date(checked.end).toISOString() : null,
      entity_metadata: checked.location ? { location: checked.location } : null, user_count: 0,
    }, true);
    this.events.push(made);
    this.note(`Scheduled event ${this.eventSaid(made)}`, { id });
    return made;
  }

  /** An event it made in this event, or (`manageEvents`) any, as live refuses others'. */
  private editableEvent(event: unknown, call: string): ScheduledEvent | null {
    requireCapability(this.manifest, ["scheduledEvents", "manageEvents"], call);
    const id = snowflake(event, "event");
    const made = this.events.find(known => known.id === id) ?? null;
    if (!made && !this.manifest.manageEvents) {
      throw new HostError(`ctx.discord.${call} takes a scheduled event the bot made (createScheduledEvent); anyone's needs \`manageEvents: true\` in the bot's manifest`);
    }
    return made;
  }

  async editScheduledEvent(event: Snowflake, edit: ScheduledEventEdit): Promise<ScheduledEvent> {
    const checked = checkScheduledEvent(edit, false);
    const made = this.editableEvent(event, "editScheduledEvent");
    const id = snowflake(event, "event");
    if (made) {
      if (checked.name !== undefined) made.name = checked.name;
      if (checked.description !== undefined) made.description = checked.description;
      if (checked.start !== undefined) made.start = checked.start;
      if (checked.end !== undefined) made.end = checked.end;
      if (checked.channel !== undefined) { made.channel = checked.channel; made.location = null; }
      if (checked.location !== undefined) { made.location = checked.location; made.channel = null; }
      if (checked.status) made.status = checked.status;
    }
    const said = Object.keys(checked).filter(key => key !== "status");
    this.note(`Edited scheduled event ${made ? `“${made.name}”` : id}${said.length ? `: ${said.join(", ")}` : ""}${checked.status ? ` (${checked.status})` : ""}`, { id });
    return made ?? scheduledEvent({ id, guild_id: this.event.guild ?? "100000000000000000", name: checked.name ?? "Event", scheduled_start_time: new Date(checked.start ?? Date.now() + 3_600_000).toISOString(),
      status: checked.status ? STATUS_CODES[checked.status] : 1, entity_type: 3, entity_metadata: { location: checked.location ?? "" } }, false);
  }

  async deleteScheduledEvent(event: Snowflake) {
    const made = this.editableEvent(event, "deleteScheduledEvent");
    const id = snowflake(event, "event");
    this.note(`Deleted scheduled event ${made ? `“${made.name}”` : id}`, { id });
    if (made) this.events.splice(this.events.indexOf(made), 1);
  }

  /** The test channel's messages (its runs'), as Discord would page them; none in a channel the preview made. */
  async fetchMessages(channel: Snowflake, options: FetchOptions) {
    requireCapability(this.manifest, "history", "fetchMessages");
    const where = snowflake(channel, "channel");
    const query = checkFetch(options);
    return this.history ? this.history(where, query) : [];
  }
}

/**
 * The test channel's messages as `fetchMessages` gives them, from its runs (newest last): what people said, and what
 * the bot replied or sent, in `channel`, paged as Discord pages (`limit` of the newest, before or after a message).
 */
export function previewMessages(runs: Array<{ request: Record<string, any> | null; actions: PreviewAction[] | null; at: number; owner: { id: Snowflake; name: string } }>,
  channel: Snowflake, channels: { try: Snowflake; general: Snowflake }, bot: { id: Snowflake; name: string }, people: Record<string, { id: Snowflake; name: string }>,
  options: FetchOptions & { limit: number }): FetchedMessage[] {
  const messages: FetchedMessage[] = [];
  for (const run of runs) {
    const request = run.request;
    const home = request?.channel === "general" ? channels.general : channels.try;
    if (request?.kind === "message" && home === channel && isSnowflake(request.messageId)) {
      const person = request.as ? Object.values(people).find(entry => entry.name === request.as) : undefined;
      const files = (request.attachments ?? []) as FetchedMessage["attachments"];
      messages.push({
        id: request.messageId, content: request.content ?? "", author: { ...(person ?? run.owner), avatar: avatarUrl(person ?? run.owner), bot: false }, at: run.at,
        ...(request.replyTo ? { replyTo: request.replyTo } : {}), ...(files?.length ? { attachments: files } : {}),
      });
    }
    for (const action of run.actions ?? []) {
      if ((action.type !== "reply" && action.type !== "send") || action.message.ephemeral || !isSnowflake(action.id)) continue;
      if ((action.channel ?? home) !== channel) continue;
      messages.push({ id: action.id, content: action.message.content ?? "", author: { ...bot, avatar: avatarUrl(bot), bot: true }, at: run.at });
    }
  }
  const after = options.after ? BigInt(options.after) : null, before = options.before ? BigInt(options.before) : null;
  const sorted = messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
    .filter(message => (after === null || BigInt(message.id) > after) && (before === null || BigInt(message.id) < before));
  // Discord's page: the oldest after `after`, else the newest.
  return after !== null ? sorted.slice(0, options.limit) : sorted.slice(-options.limit);
}

const STYLE_NAMES = Object.fromEntries(Object.entries(ButtonStyle).map(([name, style]) => [style, name])) as Record<number, NonNullable<MessageButton["style"]>>;

const emojiText = (emoji: { name: string; id?: string; animated?: boolean }) => emoji.id ? `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>` : emoji.name;
const ownId = (customId: string) => parseCustomId(customId)?.id ?? customId;
/** A select that opens a form: its own id and the form's name. */
const formOf = (customId: string) => parseFormCustomId(customId);

type Built = Record<string, any>;

function writtenButton(item: Built): MessageButton | MessageDmButton {
  const dm = item.custom_id ? parseDmButtonCustomId(item.custom_id) : null;
  if (dm) {
    return {
      type: "button", dm: true, label: item.label, style: STYLE_NAMES[item.style] as MessageDmButton["style"], customId: dm.id,
      ...(item.emoji ? { emoji: emojiText(item.emoji) } : {}), ...(item.disabled ? { disabled: true } : {}),
    };
  }
  const activity = item.custom_id ? parseActivityButtonCustomId(item.custom_id) : null;
  if (activity) {
    return {
      type: "button", activity: true, ...(activity.page ? { page: activity.page } : {}), label: item.label, style: STYLE_NAMES[item.style],
      ...(item.emoji ? { emoji: emojiText(item.emoji) } : {}), ...(item.disabled ? { disabled: true } : {}),
    };
  }
  const form = item.custom_id ? parseFormCustomId(item.custom_id) : null;
  return {
    type: "button", label: item.label, style: STYLE_NAMES[item.style],
    ...(item.custom_id ? { customId: form ? form.id : ownId(item.custom_id) } : {}), ...(form ? { modal: form.modal } : {}), ...(item.url ? { url: item.url } : {}),
    ...(item.emoji ? { emoji: emojiText(item.emoji) } : {}), ...(item.disabled ? { disabled: true } : {}),
  };
}

const PICKER_NAMES = Object.fromEntries(Object.entries(PICKER_SELECTS).map(([name, type]) => [type, name])) as Record<number, MessagePickerSelect["type"]>;
const CHANNEL_KIND_NAMES = Object.entries(CHANNEL_KINDS) as Array<[ChannelKind, readonly number[]]>;

/** A member, role, mentionable or channel select as the bot wrote it. */
function writtenPicker(item: Built): MessagePickerSelect {
  const defaults = (item.default_values ?? []) as Array<{ id: string; type: "user" | "role" | "channel" }>;
  const type = PICKER_NAMES[item.type]!;
  const kinds = item.channel_types as number[] | undefined;
  return {
    type, customId: formOf(item.custom_id)?.id ?? ownId(item.custom_id), min: item.min_values, max: item.max_values, ...(formOf(item.custom_id) ? { modal: formOf(item.custom_id)!.modal } : {}),
    ...(item.placeholder ? { placeholder: item.placeholder } : {}),
    ...(defaults.length ? { defaults: defaults.map(entry => (type === "mentionableSelect" ? (entry.type === "role" ? { role: entry.id } : { user: entry.id }) : entry.id)) } : {}),
    ...(kinds ? { channelTypes: CHANNEL_KIND_NAMES.filter(([, types]) => types.every(t => kinds.includes(t))).map(([name]) => name) } : {}),
    ...(item.disabled ? { disabled: true } : {}),
  };
}

function writtenSelect(item: Built): MessageSelect {
  const form = formOf(item.custom_id);
  return {
    type: "select",
    customId: form?.id ?? ownId(item.custom_id),
    options: (item.options as Built[]).map(option => ({
      label: option.label,
      value: option.value,
      ...(option.description ? { description: option.description } : {}),
      ...(option.emoji ? { emoji: emojiText(option.emoji) } : {}),
      ...(option.default ? { default: true } : {}),
    })),
    min: item.min_values,
    max: item.max_values,
    ...(item.placeholder ? { placeholder: item.placeholder } : {}),
    ...(item.disabled ? { disabled: true } : {}),
    ...(form ? { modal: form.modal } : {}),
  };
}

function writtenRow(row: Built): MessageRow {
  return {
    type: "row",
    components: (row.components as Built[]).map(item => item.type === ComponentType.BUTTON
      ? writtenButton(item)
      : item.type === ComponentType.STRING_SELECT ? writtenSelect(item) : writtenPicker(item)),
  };
}

const writtenMedia = (item: Built): LayoutMedia => ({ url: item.media.url, ...(item.description ? { description: item.description } : {}), ...(item.spoiler ? { spoiler: true } : {}) });

/** A checked layout component (validate.ts built it, so it is one of these) as the bot wrote it. */
function writtenLayout(item: Built): LayoutComponent {
  switch (item.type) {
    case ComponentType.CONTAINER:
      return {
        type: "container", components: (item.components as Built[]).map(writtenLayout) as Array<Exclude<LayoutComponent, { type: "container" }>>,
        ...(item.accent_color !== undefined ? { accentColor: item.accent_color } : {}), ...(item.spoiler ? { spoiler: true } : {}),
      };
    case ComponentType.SECTION:
      return {
        type: "section", text: (item.components as Built[]).map(text => text.content as string),
        accessory: item.accessory.type === ComponentType.BUTTON ? writtenButton(item.accessory) : { type: "thumbnail", ...writtenMedia(item.accessory) },
      };
    case ComponentType.TEXT_DISPLAY: return { type: "text", content: item.content };
    case ComponentType.MEDIA_GALLERY: return { type: "gallery", items: (item.items as Built[]).map(writtenMedia) };
    case ComponentType.FILE: return { type: "file", url: item.file.url, ...(item.spoiler ? { spoiler: true } : {}) };
    case ComponentType.SEPARATOR:
      return { type: "separator", ...(item.divider === false ? { divider: false } : {}), ...(item.spacing ? { spacing: item.spacing === 2 ? "large" : "small" } : {}) };
    default: return writtenRow(item);
  }
}

/** A checked payload as the bot's message again (the shape the panel draws, with the bot's own custom ids). */
function asWritten(payload: DiscordMessagePayload): PreviewMessage {
  const message: PreviewMessage = {};
  if (typeof payload.content === "string") message.content = payload.content;
  if (payload.embeds?.length) message.embeds = payload.embeds as PreviewMessage["embeds"];
  if (payload.components?.length) {
    if (isLayout(payload)) message.layout = (payload.components as Built[]).map(writtenLayout);
    else message.components = (payload.components as Built[]).map(writtenRow);
  }
  if ((payload.flags ?? 0) & MessageFlags.EPHEMERAL) message.ephemeral = true;
  if (payload.files?.length) message.files = payload.files.map(file => ({ name: file.name, contentType: file.contentType, size: file.data.byteLength }));
  return message;
}

/**
 * Whether a message in the bot's test channel gets its attention (`mentionsBot`), as in a channel it is added to on
 * Discord: it @mentions the bot (on Camel's app `@camelBot`, its member's name in Discord, or `@camel`; else the app's
 * name), or addresses it by prefix or name (src/discord/messages.ts).
 */
export function previewMentionsBot(profile: BotProfile, content: string, appName?: string, options: { mentionOnly?: boolean } = {}): boolean {
  const mentions = (profile.app ? [appName] : ["camelBot", "camel"]).flatMap(name => name?.normalize("NFC").trim() || []);
  const text = content.normalize("NFC").trimStart();
  if (mentions.some(mention => new RegExp(`^@${mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}\\p{M}_-])`, "iu").test(text))) return true;
  if (options.mentionOnly) return false;
  return profile.app ? addressesOwnBot(profile, content, appName) : addresses(profile, content);
}

/** Whether an app's flags have the Message Content intent (either kind). */
export const messageContentOn = (flags: number) => (flags & ((1 << 18) | (1 << 19))) !== 0;

/** Where a preview's agent turn streams: its run in the test channel (PreviewRuns.progress). */
export interface PreviewProgress {
  get(bot: string, seq: number): Promise<{ actions: PreviewAction[] | null } | null>;
  progress(bot: string, seq: number, actions: PreviewAction[]): Promise<void>;
}

type Payload = { content?: string; flags?: number; message_reference?: unknown };
type Files = Array<{ name: string; data: Uint8Array; contentType?: string }>;

/**
 * The Discord REST calls an agent turn's stream makes (src/app/stream.ts), made on a preview's run instead: each
 * message it would post, edit or delete is one of the run's actions, saved as it changes, so the test channel shows
 * the answer as it streams. Nothing reaches Discord.
 */
export class PreviewRest {
  private readonly runs: PreviewProgress;
  private readonly bot: string;
  private readonly seq: number;
  private readonly keepFile?: KeepFile;
  private actions?: PreviewAction[];
  constructor(runs: PreviewProgress, bot: string, seq: number, keep?: KeepFile) {
    this.runs = runs;
    this.bot = bot;
    this.seq = seq;
    this.keepFile = keep;
  }

  private async load() {
    return this.actions ??= ((await this.runs.get(this.bot, this.seq))?.actions ?? []).filter(action => action.type === "reply" || action.type === "send");
  }

  private async save() {
    await this.runs.progress(this.bot, this.seq, this.actions ?? []);
  }

  private async message(body: Payload | undefined, files: Files | undefined, before?: PreviewMessage): Promise<PreviewMessage> {
    const message: PreviewMessage = { ...before };
    if (body?.content !== undefined) message.content = body.content;
    if ((body?.flags ?? 0) & MessageFlags.EPHEMERAL) message.ephemeral = true;
    if (files?.length) {
      message.files = [];
      for (const file of files) {
        const contentType = file.contentType ?? "application/octet-stream";
        const url = this.keepFile && await this.keepFile({ name: file.name, contentType, data: file.data }).catch(() => undefined);
        message.files.push({ name: file.name, contentType, size: file.data.byteLength, ...(url ? { url } : {}) });
      }
    }
    return message;
  }

  private find(id: string) {
    return this.actions!.find(action => (action.type === "reply" || action.type === "send") && action.id === id) as Extract<PreviewAction, { type: "reply" | "send" }> | undefined;
  }

  async post<T = unknown>(path: string, options: { body?: unknown; files?: Files } = {}): Promise<T> {
    const actions = await this.load();
    if (/\/typing$/.test(path)) return {} as T;
    const id = fakeId();
    const channel = /^\/channels\/(\d+)\/messages$/.exec(path)?.[1];
    const body = options.body as Payload | undefined;
    // A channel message (a reply, when it names one), or an interaction's follow-up.
    if (channel && !body?.message_reference) actions.push({ type: "send", id, channel, message: await this.message(body, options.files) });
    else actions.push({ type: "reply", id, message: await this.message(body, options.files) });
    await this.save();
    return { id } as T;
  }

  async patch<T = unknown>(path: string, options: { body?: unknown; files?: Files } = {}): Promise<T> {
    const actions = await this.load();
    const target = path.split("/").pop()!;
    // An interaction's response is the run's first message, made by its first write.
    const found = target === "@original" ? actions[0] as Extract<PreviewAction, { type: "reply" | "send" }> | undefined : this.find(target);
    if (found) found.message = await this.message(options.body as Payload, options.files, found.message);
    else actions.push({ type: "reply", id: target === "@original" ? fakeId() : target, message: await this.message(options.body as Payload, options.files) });
    await this.save();
    return { id: (found ?? actions[actions.length - 1] as { id: Snowflake }).id } as T;
  }

  async delete<T = unknown>(path: string): Promise<T> {
    const actions = await this.load();
    const target = path.split("/").pop()!;
    const index = actions.findIndex(action => (action.type === "reply" || action.type === "send") && action.id === target);
    if (index >= 0) actions.splice(index, 1);
    await this.save();
    return undefined as T;
  }
}
