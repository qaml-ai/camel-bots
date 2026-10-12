/**
 * Slash commands for bots that share one Discord app: each bot gets one top-level guild command named after it, and its
 * manifest's commands become subcommands (`/mochi roll sides:20`). Bot names are unique per guild (see `checkCollision`)
 * so bots never collide, a guild holds up to 100 bots (Discord's 100 guild commands per app), and each bot up to 25
 * commands of up to 25 options each, within 8000 characters.
 *
 * Registration diffs a guild's registered commands against what its bound bots' released manifests want, and only
 * creates, updates or deletes the difference, so running it again is a no-op (Discord limits creates to 200 a day per
 * guild).
 */

import type { BotManifest, BotModal, CommandEvent, CommandPermission, Resolved, Snowflake } from "../types.ts";
import {
  CommandType, ComponentType, Limits, OptionType, Permissions, ResponseType, displayName,
  type RawApplicationCommand, type RawCommandOptionDef, type RawMember, type RawResolved,
} from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import { ROLE_PERMISSION_BITS } from "./manage.ts";
import { DiscordApiError, DiscordTimeoutError, RateLimitedError, type DiscordRest } from "./rest.ts";
import { discordFailure } from "./apps.ts";

export class ManifestError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`the manifest can't be registered with Discord: ${problems.join("; ")}`);
    this.name = "ManifestError";
    this.problems = problems;
  }
}

type ManifestCommand = NonNullable<BotManifest["commands"]>[number];
type ManifestOption = NonNullable<ManifestCommand["options"]>[number];

/** Discord's rule for chat-input names, as the runtime's manifest schema has it: lowercase letters (any script), digits, - and _. */
const COMMAND_NAME = /^[-_\p{Ll}\p{N}]{1,32}$/u;
const FIELD_ID = /^[A-Za-z0-9_-]{1,40}$/;
const OPTION_TYPES: Record<ManifestOption["type"], number> = {
  string: OptionType.STRING,
  integer: OptionType.INTEGER,
  number: OptionType.NUMBER,
  boolean: OptionType.BOOLEAN,
  user: OptionType.USER,
  channel: OptionType.CHANNEL,
  role: OptionType.ROLE,
  mentionable: OptionType.MENTIONABLE,
  attachment: OptionType.ATTACHMENT,
};

/** What a command's `requires` names, in Discord's bits: a role's permissions, Manage Server and Administrator. */
export const COMMAND_PERMISSION_BITS: Readonly<Record<CommandPermission, bigint>> = Object.freeze({
  ...ROLE_PERMISSION_BITS,
  manageServer: Permissions.MANAGE_GUILD,
  administrator: Permissions.ADMINISTRATOR,
});

/** Each as Discord's apps say it, for "You need … to use it". */
const PERMISSION_LABELS: Readonly<Record<CommandPermission, string>> = Object.freeze({
  view: "View Channel", send: "Send Messages", history: "Read Message History", react: "Add Reactions", attach: "Attach Files",
  embed: "Embed Links", threads: "Send Messages in Threads", createThreads: "Create Public Threads", externalEmojis: "Use External Emojis",
  useCommands: "Use Application Commands", connect: "Connect", speak: "Speak", mentionEveryone: "Mention Everyone",
  manageMessages: "Manage Messages", manageThreads: "Manage Threads", manageChannels: "Manage Channels", manageRoles: "Manage Roles",
  manageNicknames: "Manage Nicknames", changeNickname: "Change Nickname", kick: "Kick Members", ban: "Ban Members",
  timeout: "Timeout Members", manageServer: "Manage Server", administrator: "Administrator",
});

/** A command's `requires` as Discord's `default_member_permissions`: null when it has none (everyone may use it). */
export function requiredPermissions(command: Pick<ManifestCommand, "requires">): string | null {
  const bits = (command.requires ?? []).reduce((all, name) => all | (COMMAND_PERMISSION_BITS[name] ?? 0n), 0n);
  return bits ? bits.toString() : null;
}

/**
 * What a member (an interaction's: its `permissions` are theirs in the channel, overwrites included) lacks of what a
 * command requires, as Discord's apps name it (none when they may use it). Administrator has every permission.
 */
export function missingPermissions(command: Pick<ManifestCommand, "requires">, member: RawMember | undefined): string[] {
  const required = command.requires ?? [];
  if (!required.length) return [];
  let has = 0n;
  try { has = BigInt(member?.permissions ?? "0"); } catch { /* none */ }
  if (has & Permissions.ADMINISTRATOR) return [];
  return required.filter((name) => (has & COMMAND_PERMISSION_BITS[name]) !== COMMAND_PERMISSION_BITS[name]).map((name) => PERMISSION_LABELS[name]);
}

/** What to tell a member who may not use a command (missingPermissions), or null when they may. */
export function deniedCommand(command: Pick<ManifestCommand, "requires">, member: RawMember | undefined): string | null {
  const missing = missingPermissions(command, member);
  return missing.length ? `You need ${missing.join(" and ")} to use this command.` : null;
}

export interface CommandDef {
  type: 1;
  name: string;
  description: string;
  options: RawCommandOptionDef[];
  /** Who may use it (and sees it): members with all these permission bits; null, everyone. */
  default_member_permissions: string | null;
}

/** Every problem with a manifest for Discord (empty when it is fine). The release flow can show these to the builder. */
export function manifestProblems(manifest: BotManifest): string[] {
  const problems: string[] = [];
  const commands = manifest.commands ?? [];
  if (!Array.isArray(commands)) return ["commands must be an array"];
  if (commands.length > Limits.commandOptions) problems.push(`a bot can have at most ${Limits.commandOptions} commands (it has ${commands.length})`);
  const names = new Set<string>();
  for (const [i, command] of commands.entries()) {
    const at = `commands[${i}]${typeof command?.name === "string" ? ` (${command.name})` : ""}`;
    if (typeof command?.name !== "string" || !COMMAND_NAME.test(command.name)) problems.push(`${at}: the name must be 1-32 lowercase letters, digits, - or _`);
    else if (names.has(command.name)) problems.push(`${at}: the name is used twice`);
    else names.add(command.name);
    if (typeof command?.description !== "string" || command.description.length < 1 || command.description.length > Limits.commandDescription) {
      problems.push(`${at}: the description must be 1-${Limits.commandDescription} characters`);
    }
    const options = command?.options ?? [];
    if (!Array.isArray(options)) {
      problems.push(`${at}: options must be an array`);
      continue;
    }
    if (options.length > Limits.commandOptions) problems.push(`${at}: at most ${Limits.commandOptions} options`);
    const optionNames = new Set<string>();
    for (const [j, option] of options.entries()) {
      const oat = `${at}.options[${j}]`;
      if (typeof option?.name !== "string" || !COMMAND_NAME.test(option.name)) problems.push(`${oat}: the name must be 1-32 lowercase letters, digits, - or _`);
      else if (optionNames.has(option.name)) problems.push(`${oat}: the name ${option.name} is used twice`);
      else optionNames.add(option.name);
      if (typeof option?.description !== "string" || option.description.length < 1 || option.description.length > Limits.commandDescription) {
        problems.push(`${oat}: the description must be 1-${Limits.commandDescription} characters`);
      }
      if (!(option?.type in OPTION_TYPES)) problems.push(`${oat}: the type must be one of ${Object.keys(OPTION_TYPES).join(", ")}`);
      if (option?.required !== undefined && typeof option.required !== "boolean") problems.push(`${oat}: required must be a boolean`);
      if (option?.choices !== undefined) {
        if (!["string", "integer", "number"].includes(option.type)) problems.push(`${oat}: only string, integer and number options have choices`);
        if (!Array.isArray(option.choices) || option.choices.length < 1 || option.choices.length > Limits.choices) {
          problems.push(`${oat}: 1-${Limits.choices} choices`);
          continue;
        }
        for (const [k, choice] of option.choices.entries()) {
          const cat = `${oat}.choices[${k}]`;
          if (typeof choice?.name !== "string" || choice.name.length < 1 || choice.name.length > Limits.choiceName) problems.push(`${cat}: the name must be 1-${Limits.choiceName} characters`);
          const v = choice?.value;
          const ok =
            option.type === "string" ? typeof v === "string" && v.length >= 1 && v.length <= Limits.choiceValue
            : option.type === "integer" ? Number.isSafeInteger(v)
            : typeof v === "number" && Number.isFinite(v);
          if (!ok) problems.push(`${cat}: the value must be of type ${option.type}${option.type === "string" ? ` of 1-${Limits.choiceValue} characters` : ""}`);
        }
      }
      if (option?.fileTypes !== undefined) {
        if (option.type !== "attachment") problems.push(`${oat}: only attachment options have fileTypes`);
        else if (!Array.isArray(option.fileTypes) || option.fileTypes.length < 1 || option.fileTypes.length > Limits.fileTypes || option.fileTypes.some((type) => typeof type !== "string" || !FILE_TYPE.test(type))) {
          problems.push(`${oat}: fileTypes must be 1-${Limits.fileTypes} of image, video, audio or extensions such as .pdf`);
        }
      }
    }
    if (command?.ephemeral !== undefined && typeof command.ephemeral !== "boolean") problems.push(`${at}: ephemeral must be a boolean`);
    if (command?.requires !== undefined) {
      const known = Object.keys(COMMAND_PERMISSION_BITS);
      if (!Array.isArray(command.requires) || !command.requires.length || command.requires.some((name) => !known.includes(name))) {
        problems.push(`${at}: requires must list permissions among ${known.join(", ")}`);
      } else if (new Set(command.requires).size !== command.requires.length) problems.push(`${at}: requires names a permission twice`);
    }
    if (command?.modal !== undefined) {
      if (options.length) problems.push(`${at}: a command with a modal has no options`);
      problems.push(...modalProblems(`${at}.modal`, command.modal));
    }
  }
  return problems;
}

function modalProblems(at: string, modal: BotModal): string[] {
  const problems: string[] = [];
  if (typeof modal !== "object" || modal === null) return [`${at} must be an object`];
  if (typeof modal.title !== "string" || modal.title.length < 1 || modal.title.length > Limits.modalTitle) problems.push(`${at}: the title must be 1-${Limits.modalTitle} characters`);
  if (!Array.isArray(modal.fields) || modal.fields.length < 1 || modal.fields.length > Limits.modalFields) return [...problems, `${at}: 1-${Limits.modalFields} fields`];
  const ids = new Set<string>();
  for (const [i, field] of modal.fields.entries()) {
    const fat = `${at}.fields[${i}]`;
    if (typeof field?.id !== "string" || !FIELD_ID.test(field.id)) problems.push(`${fat}: the id must be 1-40 letters, digits, - or _`);
    else if (ids.has(field.id)) problems.push(`${fat}: the id ${field.id} is used twice`);
    else ids.add(field.id);
    if (typeof field?.label !== "string" || field.label.length < 1 || field.label.length > Limits.modalLabel) problems.push(`${fat}: the label must be 1-${Limits.modalLabel} characters`);
    if (field?.style !== undefined && field.style !== "short" && field.style !== "paragraph") problems.push(`${fat}: the style must be short or paragraph`);
    if (field?.required !== undefined && typeof field.required !== "boolean") problems.push(`${fat}: required must be a boolean`);
    if (field?.placeholder !== undefined && (typeof field.placeholder !== "string" || field.placeholder.length > Limits.textInputPlaceholder)) {
      problems.push(`${fat}: the placeholder must be at most ${Limits.textInputPlaceholder} characters`);
    }
    const min = field?.min ?? 0;
    const max = field?.max ?? Limits.textInputValue;
    if (!Number.isInteger(min) || min < 0 || min > Limits.textInputValue) problems.push(`${fat}: min must be an integer from 0 to ${Limits.textInputValue}`);
    if (!Number.isInteger(max) || max < 1 || max > Limits.textInputValue || max < min) problems.push(`${fat}: max must be an integer from max(1, min) to ${Limits.textInputValue}`);
  }
  return problems;
}

/** The custom id of a manifest modal: `m:` so a bot's own component ids (`b:`) can never produce one. */
export function modalCustomId(bot: string, command: string): string {
  return `m:${bot}:${command}`;
}

export function parseModalCustomId(customId: string): { bot: string; command: string } | null {
  const m = /^m:([A-Za-z0-9_-]{1,64}):([-_\p{Ll}\p{N}]{1,32})$/u.exec(customId);
  return m ? { bot: m[1]!, command: m[2]! } : null;
}

/** The interaction response that opens a command's modal (the edge sends it instead of a deferral). */
export function modalResponse(bot: string, command: string, modal: BotModal) {
  return {
    type: ResponseType.MODAL,
    data: {
      custom_id: modalCustomId(bot, command),
      title: modal.title,
      components: modal.fields.map((field) => ({
        type: ComponentType.LABEL,
        label: field.label,
        component: {
          type: ComponentType.TEXT_INPUT,
          custom_id: field.id,
          style: field.style === "paragraph" ? 2 : 1,
          required: field.required ?? true,
          ...(field.placeholder ? { placeholder: field.placeholder } : {}),
          ...(field.min !== undefined ? { min_length: field.min } : {}),
          ...(field.max !== undefined ? { max_length: field.max } : {}),
        },
      })),
    },
  };
}

function optionDef(option: ManifestOption): RawCommandOptionDef {
  return {
    type: OPTION_TYPES[option.type],
    name: option.name,
    description: option.description,
    ...(option.required ? { required: true } : {}),
    ...(option.choices ? { choices: option.choices.map((c) => ({ name: c.name, value: c.value })) } : {}),
    ...(option.fileTypes ? { file_types: fileTypes(option.fileTypes) } : {}),
  };
}

/** An attachment option's file types as Discord keeps them: extensions in lowercase, each once. */
const fileTypes = (types: string[]) => [...new Set(types.map((type) => type.toLowerCase()))];

/** Discord's file groups, or a dot-prefixed extension: what an attachment option's `fileTypes` lists. */
const FILE_TYPE = /^(image|video|audio|\.[A-Za-z0-9]{1,16})$/;

/**
 * Whether a file fits an attachment option's `fileTypes` (none: any file), as Discord's picker tells: an extension by
 * the name's, a group by the type the file was given (Discord's own lists of each group's extensions change).
 */
export function fileTypeFits(types: string[] | undefined, file: { name: string; contentType: string | null }): boolean {
  if (!types?.length) return true;
  const extension = /\.[^.]+$/.exec(file.name)?.[0]?.toLowerCase();
  const group = file.contentType?.split("/")[0];
  return fileTypes(types).some((type) => (type.startsWith(".") ? type === extension : type === group));
}

function characters(def: { name: string; description: string; options?: RawCommandOptionDef[]; choices?: Array<{ name: string; value: string | number }> }): number {
  let n = def.name.length + def.description.length;
  for (const o of def.options ?? []) n += characters(o);
  for (const c of def.choices ?? []) n += c.name.length + String(c.value).length;
  return n;
}

/**
 * The shared app's one command per bot can only be hidden as a whole (Discord sets who may use a command on the
 * top-level command, not on its subcommands): from those who lack what every subcommand requires. Each subcommand's
 * own `requires` is the edge's to check (deniedCommand).
 */
function sharedPermissions(commands: ManifestCommand[]): string | null {
  if (!commands.every((c) => c.requires?.length)) return null;
  const common = commands.reduce((all, c) => all & BigInt(requiredPermissions(c) ?? "0"), ~0n);
  return common > 0n ? common.toString() : null;
}

/** A bot's top-level command, or null when its manifest has no commands. Throws `ManifestError`. */
export function botCommand(profile: BotProfile, manifest: BotManifest): CommandDef | null {
  const problems = manifestProblems(manifest);
  if (problems.length) throw new ManifestError(problems);
  const commands = manifest.commands ?? [];
  if (commands.length === 0) return null;
  const def: CommandDef = {
    type: 1,
    name: profile.name,
    description: profile.description ?? `${profile.name}'s commands`.slice(0, Limits.commandDescription),
    options: commands.map((c) => ({
      type: OptionType.SUB_COMMAND,
      name: c.name,
      description: c.description,
      // Discord wants required options first; they are matched by name, so the order is free.
      options: [...(c.options ?? [])].sort((a, b) => Number(!!b.required) - Number(!!a.required)).map(optionDef),
    })),
    default_member_permissions: sharedPermissions(commands),
  };
  const total = characters(def);
  if (total > Limits.commandTotal) throw new ManifestError([`the commands' names, descriptions and choices add up to ${total} characters; Discord's limit is ${Limits.commandTotal}`]);
  return def;
}

/**
 * A bring-your-own app's commands: the manifest's commands, top-level (`/roll sides:20`, not `/mochi roll`), as global
 * commands used in servers only, like the shared app's guild commands. Throws `ManifestError`.
 */
export function appCommands(profile: BotProfile, manifest: BotManifest): AppCommandDef[] {
  // The same checks as the shared app's single command, so a bot that moves between them fits both.
  botCommand(profile, manifest);
  return (manifest.commands ?? []).map((c) => ({
    type: 1,
    name: c.name,
    description: c.description,
    options: [...(c.options ?? [])].sort((a, b) => Number(!!b.required) - Number(!!a.required)).map(optionDef),
    default_member_permissions: requiredPermissions(c),
    contexts: [0],
    integration_types: [0],
  }));
}

export interface AppCommandDef extends CommandDef {
  /** Where it can be used: 0, servers. */
  contexts: number[];
  /** How it is installed: 0, to a server. */
  integration_types: number[];
}

/**
 * Make a bring-your-own app's global commands match its bot's released manifest (null: none). Nothing is sent when they
 * already match; otherwise one bulk overwrite, which keeps the ids of commands that stay. The app's Activity entry point
 * (`PRIMARY_ENTRY_POINT`), which Discord makes when Activities are switched on in the portal and refuses to drop in a
 * bulk overwrite (50240), isn't the bot's: it goes back in the overwrite as Discord gave it, and is never compared,
 * changed or removed. `entryPoint`: its name, or null when the app has none.
 */
export async function syncAppCommands(rest: DiscordRest, applicationId: Snowflake, profile: BotProfile, manifest: BotManifest | null): Promise<{ changed: boolean; entryPoint: string | null }> {
  const desired = manifest ? appCommands(profile, manifest) : [];
  const path = `/applications/${applicationId}/commands`;
  const all = (await rest.get<RawApplicationCommand[]>(path)) ?? [];
  const kept = all.filter((command) => command.type === CommandType.PRIMARY_ENTRY_POINT);
  const existing = all.filter((command) => command.type !== CommandType.PRIMARY_ENTRY_POINT);
  const entryPoint = kept[0]?.name ?? null;
  const key = (defs: Array<{ name: string; description: string; options?: RawCommandOptionDef[]; type?: number; contexts?: number[] | null; default_member_permissions?: string | null }>) =>
    JSON.stringify(defs.map((d) => [d.type ?? 1, JSON.stringify(d.contexts ?? null), canonical(d)]).sort());
  if (key(existing) === key(desired)) return { changed: false, entryPoint };
  await rest.put(path, { body: [...desired, ...kept] });
  return { changed: true, entryPoint };
}

/**
 * The users, roles and channels Discord resolved, as events carry them (`Resolved`): names only (a member's display
 * name), never more of anyone's profile. Undefined when there are none.
 */
export function readResolved(resolved: RawResolved | undefined): Resolved | undefined {
  if (!resolved) return undefined;
  const out: Resolved = {};
  const users = Object.values(resolved.users ?? {});
  if (users.length) out.users = Object.fromEntries(users.map((user) => [user.id, { id: user.id, name: displayName(user, resolved.members?.[user.id]), ...(user.bot ? { bot: true } : {}) }]));
  const roles = Object.values(resolved.roles ?? {});
  if (roles.length) out.roles = Object.fromEntries(roles.map((role) => [role.id, { id: role.id, name: role.name }]));
  const channels = Object.values(resolved.channels ?? {});
  if (channels.length) out.channels = Object.fromEntries(channels.map((channel) => [channel.id, { id: channel.id, name: channel.name ?? "" }]));
  return Object.keys(out).length ? out : undefined;
}

type OptionValues = CommandEvent["options"];

/** An option's value as `CommandEvent` carries it: an attachment option's, the file it names (its metadata and CDN URL). */
function optionValue(o: { type: number; value?: unknown }, resolved: RawResolved | undefined): OptionValues[string] | undefined {
  if (o.type === OptionType.ATTACHMENT) {
    const file = typeof o.value === "string" ? resolved?.attachments?.[o.value] : undefined;
    return file ? { id: file.id, name: file.filename, url: file.url, contentType: file.content_type ?? null, size: file.size } : undefined;
  }
  return typeof o.value === "string" || typeof o.value === "number" || typeof o.value === "boolean" ? o.value : undefined;
}

/**
 * Why a bring-your-own app's commands aren't registered, for its owner (`CommandsProblem.detail`): a bulk overwrite is
 * all or nothing, so Discord refusing one command leaves the commands registered before, all of them.
 */
export function registrationDetail(bot: string, error: unknown, app?: Snowflake): string {
  const why = error instanceof ManifestError ? error.message
    : error instanceof DiscordApiError && error.code === 50240 ? "Discord wants the app's Discord Activity entry point command kept in every update, and this one left it out"
    : discordFailure("Discord refused them", error, app);
  return `Discord didn't take ${bot}'s slash commands (${why}), so Discord still shows the ones it had before, and new ones are missing. camel tries again every 5 minutes; publishing the bot again tries now.`;
}

/** A bring-your-own app's command and its options from an interaction's data, in the shape `CommandEvent` carries. */
export function readTopLevel(name: string | undefined, options: Array<{ name: string; type: number; value?: unknown }> | undefined, resolved?: RawResolved): { name: string; options: OptionValues } | null {
  if (!name) return null;
  const values: OptionValues = {};
  for (const o of options ?? []) {
    if (o.type === OptionType.SUB_COMMAND || o.type === OptionType.SUB_COMMAND_GROUP) return null;
    const value = optionValue(o, resolved);
    if (value !== undefined) values[o.name] = value;
  }
  return { name, options: values };
}

/** The fields that matter for a diff, in a stable shape, so Discord's defaults and extra fields don't look like changes. */
export function canonical(def: { name: string; description: string; options?: RawCommandOptionDef[]; default_member_permissions?: string | null }): string {
  const options = (os: RawCommandOptionDef[] | undefined): unknown =>
    os?.length
      ? os.map((o) => ({
          type: o.type,
          name: o.name,
          description: o.description,
          required: o.type === OptionType.SUB_COMMAND || o.type === OptionType.SUB_COMMAND_GROUP ? undefined : !!o.required,
          choices: o.choices?.length ? o.choices.map((c) => ({ name: c.name, value: c.value })) : undefined,
          autocomplete: o.autocomplete || undefined,
          file_types: o.file_types?.length ? o.file_types : undefined,
          options: options(o.options),
        }))
      : undefined;
  return JSON.stringify({ name: def.name, description: def.description, options: options(def.options), permissions: def.default_member_permissions ?? null });
}

export interface SyncResult {
  guild: Snowflake;
  created: string[];
  updated: string[];
  deleted: string[];
  unchanged: string[];
  /** Bots whose manifest couldn't be registered (their registered command, if any, is left alone). */
  errors: Array<{ bot: string; error: string }>;
  /** Set when nothing was synced because the shared app is not in the guild (Discord's Missing Access, or no such guild). */
  skipped?: string;
}

export class CommandRegistrar {
  readonly #rest: DiscordRest;
  readonly #applicationId: Snowflake;
  readonly #directory: BotDirectory;
  readonly #locks = new Map<Snowflake, Promise<unknown>>();

  constructor(options: { rest: DiscordRest; applicationId: Snowflake; directory: BotDirectory }) {
    this.#rest = options.rest;
    this.#applicationId = options.applicationId;
    this.#directory = options.directory;
  }

  /**
   * On a release (or rollback, rename, move) of a bot: sync every guild it is bound to. Each is tried, so one that fails
   * doesn't keep the others behind; the first failure is thrown after. But when Discord didn't answer in time, or is
   * limiting all of the token's requests (its global limit), the rest aren't tried (each would wait as long, or fail
   * the same, one after another): they are logged as not attempted, and a sync (the next release, or moving the bot
   * where it is) catches them up. One server's limit (commands are limited per server: a day's creates, say) is that
   * server's alone, and the others go on.
   */
  async registerBot(bot: string): Promise<SyncResult[]> {
    const results: SyncResult[] = [];
    const failures: unknown[] = [];
    const guilds = await this.#directory.botGuilds(bot);
    for (const [index, guild] of guilds.entries()) {
      try { results.push(await this.syncGuild(guild, bot)); }
      catch (error) {
        failures.push(error);
        const reason = error instanceof DiscordTimeoutError ? "timeout" : error instanceof RateLimitedError && error.global ? "global rate limit" : null;
        if (reason) {
          if (index + 1 < guilds.length) console.error(JSON.stringify({ type: "register_bot_stopped", bot, after: guild, reason, notAttempted: guilds.slice(index + 1) }));
          break;
        }
      }
    }
    if (failures.length) throw failures[0];
    return results;
  }

  /**
   * Make a guild's registered commands match its bound bots' released manifests (`bot`: the one that asked, for the
   * log). One sync per guild at a time.
   */
  syncGuild(guild: Snowflake, bot?: string): Promise<SyncResult> {
    const run = (this.#locks.get(guild) ?? Promise.resolve()).catch(() => undefined).then(() => this.#sync(guild, bot));
    this.#locks.set(guild, run);
    void run.finally(() => {
      if (this.#locks.get(guild) === run) this.#locks.delete(guild);
    }).catch(() => undefined);
    return run;
  }

  async #sync(guild: Snowflake, bot?: string): Promise<SyncResult> {
    const result: SyncResult = { guild, created: [], updated: [], deleted: [], unchanged: [], errors: [] };
    const desired = new Map<string, CommandDef>();
    const keep = new Set<string>();
    for (const { bot } of await this.#directory.guildBots(guild)) {
      try {
        const manifest = await this.#directory.manifest(bot.id);
        const def = manifest && botCommand(bot, manifest);
        if (def) desired.set(def.name, def);
      } catch (error) {
        result.errors.push({ bot: bot.id, error: error instanceof Error ? error.message : String(error) });
        keep.add(bot.name);
      }
    }
    const base = `/applications/${this.#applicationId}/guilds/${guild}/commands`;
    let existing: RawApplicationCommand[];
    try {
      existing = (await this.#rest.get<RawApplicationCommand[]>(base)) ?? [];
    } catch (error) {
      // The shared app is not in that guild (any more): Missing Access, or no such guild. There are no commands of its
      // there to change; a bot under its own app can be bound in a guild the shared app has left, or never joined.
      // TODO: show "camel isn't in this server" on a camel bot's such bindings: the API has it (a binding's camelInstalled).
      if (!(error instanceof DiscordApiError) || !((error.status === 403 && error.code === 50001) || (error.status === 404 && error.code === 10004))) throw error;
      console.log(JSON.stringify({ type: "guild_sync_skipped", guild, bot: bot ?? null, status: error.status, code: error.code }));
      return { ...result, skipped: error.message };
    }
    const byName = new Map(existing.map((c) => [c.name, c]));

    // Deletes first, so a full guild has room for the new ones.
    for (const command of existing) {
      if (desired.has(command.name) || keep.has(command.name)) continue;
      await this.#rest.delete(`${base}/${command.id}`);
      result.deleted.push(command.name);
    }
    for (const def of desired.values()) {
      const current = byName.get(def.name);
      if (!current) {
        await this.#rest.post(base, { body: def });
        result.created.push(def.name);
      } else if (canonical(current) !== canonical(def) || (current.type ?? 1) !== 1) {
        await this.#rest.patch(`${base}/${current.id}`, { body: def });
        result.updated.push(def.name);
      } else result.unchanged.push(def.name);
    }
    return result;
  }
}

/** The subcommand and its options from an interaction's data, in the shape `CommandEvent` carries. */
export function readSubcommand(options: Array<{ name: string; type: number; value?: unknown; options?: unknown[] }> | undefined, resolved?: RawResolved): { name: string; options: OptionValues } | null {
  const sub = options?.[0];
  if (!sub || sub.type !== OptionType.SUB_COMMAND) return null;
  const values: OptionValues = {};
  for (const o of (sub.options ?? []) as Array<{ name: string; type: number; value?: unknown }>) {
    const value = optionValue(o, resolved);
    if (value !== undefined) values[o.name] = value;
  }
  return { name: sub.name, options: values };
}
