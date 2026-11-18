/**
 * Slash commands for bots that share one Discord app: each bot gets one top-level guild command named after it, and its
 * manifest's commands become subcommands (`/mochi roll sides:20`), or, with a `group`, subcommands of a subcommand group
 * (`/mochi mod ban user:@x`). Bot names are unique per guild (see `checkCollision`) so bots never collide, a guild holds
 * up to 100 bots (Discord's 100 guild commands per app), and each bot up to 100 commands (COMMAND_LIMITS: 25 entries at
 * the top, a group of up to 25 being one) of up to 25 options each, within 8000 characters.
 *
 * Registration diffs a guild's registered commands against what its bound bots' released manifests want, and only
 * creates, updates or deletes the difference, so running it again is a no-op (Discord limits creates to 200 a day per
 * guild).
 */

import { createHash } from "node:crypto";
import { commandWork, INVISIBLE, type CommandWorkLane } from "./command-work.ts";
import { deferredServerCommandCreate } from "./server-commands.ts";
import type { BotManifest, CommandEvent, CommandPermission, Resolved, ServerCommand, Snowflake } from "../types.ts";
import {
  CHANNEL_KINDS, CommandType, Limits, OptionType, Permissions, avatarUrl, displayName,
  type RawApplicationCommand, type RawCommandOptionDef, type RawMember, type RawResolved,
} from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import { COMMAND_PERMISSION_BITS } from "./manage.ts";
import { modalProblems } from "./modals.ts";
import { COMMAND_NAME_CHARS, COMMAND_NAME_RULE, MODAL_NAME, isCommandName } from "./validate.ts";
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

export { COMMAND_PERMISSION_BITS };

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

/**
 * How a bot's commands fit Discord: 25 entries under the bot's command (the shared app's `/mochi`), each a command or a
 * group of up to 25 (`/mochi mod ban`), and 100 commands in all (ours: the 8000 characters of one command bind about
 * there). An own app's are its top-level commands, a group one with subcommands (`/mod ban`), so both fit either app.
 */
export const COMMAND_LIMITS = Object.freeze({ entries: Limits.commandOptions, perGroup: Limits.commandOptions, total: 100 });

/** What is wrong with how commands are grouped (names and groups checked apart): counts, and a group named as a command. */
export function commandLayoutProblems(commands: ReadonlyArray<{ name?: unknown; group?: unknown }>): string[] {
  const problems: string[] = [];
  if (commands.length > COMMAND_LIMITS.total) problems.push(`a bot can have at most ${COMMAND_LIMITS.total} commands (it has ${commands.length})`);
  const groups = new Map<string, number>();
  for (const command of commands) if (typeof command?.group === "string") groups.set(command.group, (groups.get(command.group) ?? 0) + 1);
  const ungrouped = commands.filter((command) => command?.group === undefined);
  for (const command of ungrouped) {
    if (typeof command?.name === "string" && groups.has(command.name)) problems.push(`${command.name} is both a command and a group: rename one`);
  }
  const entries = ungrouped.length + groups.size;
  if (entries > COMMAND_LIMITS.entries) {
    problems.push(`a bot's commands and groups count ${entries} at the top, and Discord takes ${COMMAND_LIMITS.entries}: put some commands in a group (\`group: "mod"\` makes /<bot> mod <command>), 25 to a group`);
  }
  for (const [group, count] of groups) if (count > COMMAND_LIMITS.perGroup) problems.push(`group ${group} has ${count} commands; a group takes ${COMMAND_LIMITS.perGroup}`);
  return problems;
}

/**
 * What the bot's own command adds to its commands' characters on the shared app at most (its name, 32, and its
 * description, 100): a check without the bot (`commandSizeProblems`) counts these as used, so a bot that checks clean
 * registers under any name, and on its own app (each command there is its own, and smaller).
 */
const BOT_COMMAND_CHARACTERS = 32 + Limits.commandDescription;

/**
 * Discord's 8000 characters for one command (names, descriptions and choices' names and values, options and
 * subcommands included), as the commands make the shared app's one command of the bot (`botCommand`): a problem when
 * they don't fit, whatever the bot is called. Lenient about shapes: other checks report those.
 */
export function commandSizeProblems(commands: ReadonlyArray<unknown>): string[] {
  const total = commandCharacters(commands);
  if (total <= Limits.commandTotal) return [];
  return [
    `the commands' names, descriptions, options and choices add up to about ${total} characters with the bot's own command, and Discord takes ${Limits.commandTotal} at most: ` +
    `shorten descriptions (options' too) and choices, or drop some commands or choices`,
  ];
}

/** The characters commandSizeProblems counts (the bot's own command's included), of Discord's 8000. */
export function commandCharacters(commands: ReadonlyArray<unknown>): number {
  const length = (value: unknown) => typeof value === "string" ? value.length : typeof value === "number" ? String(value).length : 0;
  const list = (value: unknown): Array<Record<string, unknown>> => Array.isArray(value) ? value.filter((entry) => entry && typeof entry === "object") : [];
  let total = BOT_COMMAND_CHARACTERS;
  const groups = new Map<string, string[]>();
  for (const command of list(commands)) {
    total += length(command.name) + length(command.description);
    for (const option of list(command.options)) {
      total += length(option.name) + length(option.description);
      for (const choice of list(option.choices)) total += length(choice.name) + length(choice.value);
    }
    if (typeof command.group === "string") groups.set(command.group, [...groups.get(command.group) ?? [], typeof command.name === "string" ? command.name : ""]);
  }
  // A group's own name and description (its commands' names: groupDescription).
  for (const [group, names] of groups) total += group.length + Math.min(`${group}: ${names.join(", ")}`.length, Limits.commandDescription);
  return total;
}

/** Every problem with a manifest for Discord (empty when it is fine). The release flow can show these to the builder. */
export function manifestProblems(manifest: BotManifest): string[] {
  const problems: string[] = [];
  const commands = manifest.commands ?? [];
  if (!Array.isArray(commands)) return ["commands must be an array"];
  problems.push(...commandLayoutProblems(commands));
  const paths = new Set<string>();
  for (const [i, command] of commands.entries()) {
    const at = `commands[${i}]${typeof command?.name === "string" ? ` (${command.name})` : ""}`;
    // A command is its group and name: /giveaway create and /ember create are two, as on Discord.
    if (!isCommandName(command?.name)) problems.push(`${at}: the name must be ${COMMAND_NAME_RULE}`);
    else if (paths.has(commandPath(command))) problems.push(`${at}: /${commandPath(command)} is used twice`);
    else paths.add(commandPath(command));
    if (typeof command?.description !== "string" || command.description.length < 1 || command.description.length > Limits.commandDescription) {
      problems.push(`${at}: the description must be 1-${Limits.commandDescription} characters`);
    }
    if (command?.group !== undefined && !isCommandName(command.group)) problems.push(`${at}: the group must be ${COMMAND_NAME_RULE}`);
    const options = command?.options ?? [];
    if (!Array.isArray(options)) {
      problems.push(`${at}: options must be an array`);
      continue;
    }
    if (options.length > Limits.commandOptions) problems.push(`${at}: at most ${Limits.commandOptions} options`);
    const optionNames = new Set<string>();
    for (const [j, option] of options.entries()) {
      const oat = `${at}.options[${j}]`;
      if (!isCommandName(option?.name)) problems.push(`${oat}: the name must be ${COMMAND_NAME_RULE}`);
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
      if (option?.channelTypes !== undefined) {
        const kinds = Object.keys(CHANNEL_KINDS);
        if (option.type !== "channel") problems.push(`${oat}: only channel options have channelTypes`);
        else if (!Array.isArray(option.channelTypes) || !option.channelTypes.length || option.channelTypes.some((kind) => typeof kind !== "string" || !kinds.includes(kind))) {
          problems.push(`${oat}: channelTypes must list some of ${kinds.join(", ")}`);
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
    if (command?.dms !== undefined && typeof command.dms !== "boolean") problems.push(`${at}: dms must be a boolean`);
    // In a DM there are no permissions to check: a command for some members only stays in servers.
    if (command?.dms === true && command.requires !== undefined) problems.push(`${at}: a command with requires can't be used in DMs (dms)`);
    if (command?.userInstall !== undefined && typeof command.userInstall !== "boolean") problems.push(`${at}: userInstall must be a boolean`);
    // Where it is user-installed there are no member permissions to check either.
    if (command?.userInstall === true && command.requires !== undefined) problems.push(`${at}: a command with requires can't be user-installed (userInstall)`);
    if (command?.requires !== undefined) {
      const known = Object.keys(COMMAND_PERMISSION_BITS);
      if (!Array.isArray(command.requires) || !command.requires.length || command.requires.some((name) => !known.includes(name))) {
        problems.push(`${at}: requires must list permissions among ${known.join(", ")}`);
      } else if (new Set(command.requires).size !== command.requires.length) problems.push(`${at}: requires names a permission twice`);
    }
    if (command?.modal !== undefined) {
      if (options.length) problems.push(`${at}: a command with a modal has no options`);
      if (typeof command.modal === "string") {
        if (!manifest.modals?.[command.modal]) problems.push(`${at}.modal: the manifest has no modal "${command.modal}"`);
      } else problems.push(...modalProblems(`${at}.modal`, command.modal));
    }
  }
  if (manifest.modals !== undefined) {
    if (typeof manifest.modals !== "object" || manifest.modals === null || Array.isArray(manifest.modals)) problems.push("modals must be an object of forms by name");
    else {
      const named = Object.entries(manifest.modals);
      if (named.length > Limits.modals) problems.push(`a bot can have at most ${Limits.modals} modals (it has ${named.length})`);
      for (const [name, modal] of named) {
        if (!MODAL_NAME.test(name)) problems.push(`modals.${name}: the name must be 1-32 lowercase letters, digits, - or _`);
        problems.push(...modalProblems(`modals.${name}`, modal));
      }
    }
  }
  return problems;
}

/** A command as people type it after the bot's: its group first when it has one (`giveaway create`). Its identity in a manifest. */
export const commandPath = (command: { name: string; group?: string }) => command.group ? `${command.group} ${command.name}` : command.name;

/**
 * The command `name` names, and `group` when given (one with no group when it is undefined). Lenient where only a name
 * is known (`lenient`: a form opened before commands could share a name, a preview's shorthand): the ungrouped command
 * so named, else the only one.
 */
export function findCommand<C extends { name: string; group?: string }>(commands: readonly C[] | undefined, name: string, group?: string, lenient = false): C | undefined {
  const named = (commands ?? []).filter((command) => command.name === name);
  const exact = named.find((command) => command.group === group);
  return exact ?? (lenient && group === undefined && named.length === 1 ? named[0] : undefined);
}

/**
 * The custom id of a manifest modal: `m:` so a bot's own component ids (`b:`) can never produce one; a grouped
 * command's has its group (`m:<bot>:<group>:<command>`), as two groups may have a command of the same name.
 */
export function modalCustomId(bot: string, command: string, group?: string): string {
  return group === undefined ? `m:${bot}:${command}` : `m:${bot}:${group}:${command}`;
}

const MODAL_CUSTOM_ID = new RegExp(`^m:([A-Za-z0-9_-]{1,64}):(?:([${COMMAND_NAME_CHARS}]{1,32}):)?([${COMMAND_NAME_CHARS}]{1,32})$`, "u");

/** A modal's custom id read back: `group` when the id has one (a form opened before ids had it has none). */
export function parseModalCustomId(customId: string): { bot: string; command: string; group?: string } | null {
  const m = MODAL_CUSTOM_ID.exec(customId);
  return m ? { bot: m[1]!, command: m[3]!, ...(m[2] ? { group: m[2] } : {}) } : null;
}

function optionDef(option: ManifestOption): RawCommandOptionDef {
  return {
    type: OPTION_TYPES[option.type],
    name: option.name,
    description: option.description,
    ...(option.required ? { required: true } : {}),
    ...(option.choices ? { choices: option.choices.map((c) => ({ name: c.name, value: c.value })) } : {}),
    ...(option.fileTypes ? { file_types: fileTypes(option.fileTypes) } : {}),
    ...(option.channelTypes?.length ? { channel_types: channelTypes(option.channelTypes) } : {}),
  };
}

/** A channel option's channel kinds as Discord's channel types, each once, in order (a thread is three). */
const channelTypes = (kinds: NonNullable<ManifestOption["channelTypes"]>) => [...new Set(kinds.flatMap((kind) => CHANNEL_KINDS[kind] ?? []))].sort((a, b) => a - b);

/** An attachment option's file types as Discord keeps them: extensions in lowercase, each once. */
const fileTypes = (types: string[]) => [...new Set(types.map((type) => type.toLowerCase()))];

/** Discord's file groups, or a dot-prefixed extension: what an attachment option's `fileTypes` lists. */
export const FILE_TYPE = /^(image|video|audio|\.[A-Za-z0-9]{1,16})$/;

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

/** A command as a subcommand (of the shared app's bot command, or of a group). */
function subcommandDef(c: ManifestCommand): RawCommandOptionDef {
  return {
    type: OptionType.SUB_COMMAND,
    name: c.name,
    description: c.description,
    // Discord wants required options first; they are matched by name, so the order is free.
    options: [...(c.options ?? [])].sort((a, b) => Number(!!b.required) - Number(!!a.required)).map(optionDef),
  };
}

/** The commands by group, in the manifest's order: `[null, [command]]` for each ungrouped one, `[group, commands]` where a group's first is. */
function grouped(commands: ManifestCommand[]): Array<[string | null, ManifestCommand[]]> {
  const out: Array<[string | null, ManifestCommand[]]> = [];
  const groups = new Map<string, ManifestCommand[]>();
  for (const c of commands) {
    if (c.group === undefined) { out.push([null, [c]]); continue; }
    const members = groups.get(c.group);
    if (members) { members.push(c); continue; }
    const fresh = [c];
    groups.set(c.group, fresh);
    out.push([c.group, fresh]);
  }
  return out;
}

/** A group's description, which the manifest doesn't give: its commands' names. */
const groupDescription = (group: string, members: ManifestCommand[]) => {
  const all = `${group}: ${members.map((c) => c.name).join(", ")}`;
  return all.length <= Limits.commandDescription ? all : `${all.slice(0, Limits.commandDescription - 1)}…`;
};

/** A bot's top-level command, or null when its manifest has no commands. Throws `ManifestError`. */
export function botCommand(profile: BotProfile, manifest: BotManifest, page: readonly ServerCommand[] = []): CommandDef | null {
  const problems = manifestProblems(manifest);
  if (problems.length) throw new ManifestError(problems);
  const commands = [...manifest.commands ?? [], ...mergeServerCommands(manifest, page).commands];
  if (commands.length === 0) return null;
  const def: CommandDef = {
    type: 1,
    name: profile.name,
    description: profile.description ?? `${profile.name}'s commands`.slice(0, Limits.commandDescription),
    // In the manifest's order: a group where its first command is.
    options: grouped(commands).map(([group, members]) => group === null ? subcommandDef(members[0]!)
      : { type: OptionType.SUB_COMMAND_GROUP, name: group, description: groupDescription(group, members), options: members.map(subcommandDef) }),
    default_member_permissions: sharedPermissions(commands),
  };
  const total = characters(def);
  if (total > Limits.commandTotal) throw new ManifestError([`the commands' names, descriptions and choices add up to ${total} characters; Discord's limit is ${Limits.commandTotal}`]);
  return def;
}

/** Manifest entries always fit first. Remove clashes, then trim page entries from the end until the whole list fits. */
export function mergeServerCommands(manifest: Pick<BotManifest, "commands">, page: readonly ServerCommand[]): { commands: ServerCommand[]; error: string | null } {
  const fixed = manifest.commands ?? [];
  const names = new Set(fixed.flatMap(command => [command.name, ...(command.group ? [command.group] : [])]));
  const commands = page.filter(command => !names.has(command.name));
  while (commands.length && (commandLayoutProblems([...fixed, ...commands]).length || commandSizeProblems([...fixed, ...commands]).length)) commands.pop();
  const kept = new Set(commands.map(command => command.name));
  const omitted = page.filter(command => !kept.has(command.name));
  return { commands, error: omitted.length ? omitted.map(command => `/${command.name} didn't fit`).join("; ") : null };
}

/** Runtime shape of a page command (registration itself needs only its name and description). */
export function serverCommand(command: ServerCommand): ManifestCommand {
  const { form, ...rest } = command;
  return { ...rest, ...(form ? { modal: form } : {}) };
}

/**
 * A bring-your-own app's commands: the manifest's commands, top-level (`/roll sides:20`, not `/mochi roll`), and each
 * group one command with its commands under it (`/mod ban`), as global commands used in servers, like the shared app's
 * guild commands; and in DMs with its bot too, a command with `dms: true` (a group: when all of its are). The shared
 * app's are guild commands, which Discord never shows in DMs (#292). Throws `ManifestError`.
 */
export function appCommands(profile: BotProfile, manifest: BotManifest): AppCommandDef[] {
  // The same checks as the shared app's single command, so a bot that moves between them fits both.
  botCommand(profile, manifest);
  // User-installed (a group: when all of its are): installed to people too, and usable in servers, the bot's DM and
  // other DMs and group DMs; else in DMs with the bot too with `dms`.
  const user = (members: ManifestCommand[]) => members.every((command) => command.userInstall === true);
  const contexts = (members: ManifestCommand[]) => user(members) ? [0, 1, 2] : members.every((command) => command.dms === true) ? [0, 1] : [0];
  const installs = (members: ManifestCommand[]) => user(members) ? [0, 1] : [0];
  return grouped(manifest.commands ?? []).map(([group, members]) => group === null
    ? { type: 1, name: members[0]!.name, description: members[0]!.description, options: subcommandDef(members[0]!).options!, default_member_permissions: requiredPermissions(members[0]!), contexts: contexts(members), integration_types: installs(members) }
    // A group is a command of its own, its commands its subcommands (`/mod ban`), hidden as the shared app's is.
    : { type: 1, name: group, description: groupDescription(group, members), options: members.map(subcommandDef), default_member_permissions: sharedPermissions(members), contexts: contexts(members), integration_types: installs(members) });
}

export interface AppCommandDef extends CommandDef {
  /** Where it can be used: 0, servers; 1, DMs with the app's bot; 2, other DMs and group DMs (user-installed). */
  contexts: number[];
  /** How it is installed: 0, to a server; 1, to a person (userInstall). */
  integration_types: number[];
}

/**
 * Make a bring-your-own app's global commands match its bot's released manifest (null: none). Nothing is sent when they
 * already match; otherwise one bulk overwrite, which keeps the ids of commands that stay. The app's Activity entry point
 * (`PRIMARY_ENTRY_POINT`), which Discord makes when Activities are switched on in the portal and refuses to drop in a
 * bulk overwrite (50240), isn't the bot's: it goes back in the overwrite as Discord gave it, and is never compared,
 * changed or removed. `entryPoint`: its name, or null when the app has none.
 *
 * Discord can keep a command in a shape other than the one sent (it fills in or rewrites a field), so what it answers
 * an overwrite with may never compare equal to what the bot wants. Each such overwrite is remembered in `settled` (what
 * was sent, and what Discord kept of it), and Discord holding exactly that while the bot still wants the same counts as
 * matching: without it every check (each app's, every 5 minutes) sent the overwrite again, and each one gave the
 * commands a new version, which Discord's apps answer with "This command is outdated" until they reload.
 */
export async function syncAppCommands(rest: DiscordRest, applicationId: Snowflake, profile: BotProfile, manifest: BotManifest | null, settled: Map<Snowflake, SettledCommands> = SETTLED): Promise<{ changed: boolean; entryPoint: string | null; drift?: CommandsDrift }> {
  const desired = manifest ? appCommands(profile, manifest) : [];
  const path = `/applications/${applicationId}/commands`;
  const all = (await rest.get<RawApplicationCommand[]>(path)) ?? [];
  const kept = all.filter((command) => command.type === CommandType.PRIMARY_ENTRY_POINT);
  const existing = all.filter((command) => command.type !== CommandType.PRIMARY_ENTRY_POINT);
  const entryPoint = kept[0]?.name ?? null;
  const want = commandsKey(desired);
  const have = commandsKey(existing);
  if (have === want) {
    settled.delete(applicationId);
    return { changed: false, entryPoint };
  }
  const before = settled.get(applicationId);
  if (before && before.sent === want && before.kept === have) return { changed: false, entryPoint };
  const drift = commandsDrift(desired, existing);
  const answer = await rest.put<RawApplicationCommand[] | null>(path, { body: [...desired, ...kept] });
  const stored = Array.isArray(answer) ? answer.filter((command) => command.type !== CommandType.PRIMARY_ENTRY_POINT) : null;
  const storedKey = stored && commandsKey(stored);
  if (stored && storedKey !== want) {
    settled.set(applicationId, { sent: want, kept: storedKey! });
    // What Discord changed, so canonical() can learn it: the first command whose shapes differ, both ways.
    const sent = new Set(desired.map((def) => canonical(def)));
    const got = new Set(stored.map((def) => canonical(def)));
    console.log(JSON.stringify({
      type: "app_commands_reshaped", app: applicationId, bot: profile.id,
      sent: [...sent].find((def) => !got.has(def))?.slice(0, 1000) ?? null, kept: [...got].find((def) => !sent.has(def))?.slice(0, 1000) ?? null,
    }));
  } else settled.delete(applicationId);
  return { changed: true, entryPoint, drift };
}

/** How an app's commands on Discord differed from its bot's, by name: what an overwrite put right. */
export interface CommandsDrift {
  /** The bot's commands Discord didn't have. */
  missing: string[];
  /** Commands Discord had that the bot doesn't (someone else's, or an older release's). */
  extra: string[];
  /** Commands both had, in another shape. */
  changed: string[];
}

function commandsDrift(desired: AppCommandDef[], existing: RawApplicationCommand[]): CommandsDrift {
  const key = (def: { name: string; description: string; options?: RawCommandOptionDef[]; type?: number; contexts?: number[] | null; default_member_permissions?: string | null }) => commandsKey([def]);
  const want = new Map(desired.map((def) => [def.name, key(def)]));
  const have = new Map(existing.map((def) => [def.name, key(def)]));
  return {
    missing: [...want.keys()].filter((name) => !have.has(name)),
    extra: [...have.keys()].filter((name) => !want.has(name)),
    changed: [...want].filter(([name, def]) => have.has(name) && have.get(name) !== def).map(([name]) => name),
  };
}

/** An overwrite whose commands Discord kept in another shape (`syncAppCommands`): the keys of what was sent and what it kept. */
export interface SettledCommands {
  sent: string;
  kept: string;
}

/** This process's settled overwrites, by app. Lost on a restart, which costs each such app one overwrite more. */
const SETTLED = new Map<Snowflake, SettledCommands>();

/** Guild memos never share the global app key; a page revision or manifest change invalidates the old settlement. */
export class GuildSettlements extends Map<string, SettledCommands & { revision: string }> {
  override get(key: string) {
    const value = super.get(key);
    if (value) { super.delete(key); super.set(key, value); }
    return value;
  }
  override set(key: string, value: SettledCommands & { revision: string }): this {
    super.delete(key);
    super.set(key, value);
    if (this.size > 512) super.delete(this.keys().next().value!);
    return this;
  }
}
const GUILD_SETTLED = new GuildSettlements();
export const commandRevision = (...parts: unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const missingCommandGuild = (error: unknown): error is DiscordApiError => error instanceof DiscordApiError
  && ((error.status === 403 && error.code === 50001) || (error.status === 404 && error.code === 10004));
export const refusedPageCommands = (error: unknown): error is DiscordApiError => error instanceof DiscordApiError && error.status >= 400 && error.status < 500 && error.status !== 429;

/** Caller holds the app/server lock and has just read the desired state. Activity entry points stay out of this scope. */
export async function syncAppGuildCommands(rest: DiscordRest, app: string, guild: string, commands: readonly ServerCommand[], revision: string,
  charge: (names: string[], desired: string) => Promise<void> = async () => {}, settled = GUILD_SETTLED, deferCreates = false): Promise<{ changed: boolean; deferred?: boolean }> {
  let desired: CommandDef[] = commands.map(command => ({ type: 1, name: command.name, description: command.description, options: [], default_member_permissions: null }));
  const path = `/applications/${app}/guilds/${guild}/commands`;
  const key = JSON.stringify([app, guild]);
  const before = settled.get(key);
  if (before?.revision !== revision) settled.delete(key);
  const existing = ((await rest.get<RawApplicationCommand[]>(path)) ?? []).filter(command => command.type !== CommandType.PRIMARY_ENTRY_POINT);
  const canUpdate = (command: CommandDef) => existing.some(current => current.name === command.name && (current.type ?? 1) === 1);
  const deferred = deferCreates && desired.some(command => !canUpdate(command));
  if (deferCreates) desired = desired.filter(canUpdate);
  const want = commandsKey(desired), have = commandsKey(existing);
  if (want === have) { settled.delete(key); return { changed: false, ...(deferred ? { deferred } : {}) }; }
  const memo = settled.get(key);
  if (memo?.sent === want && memo.kept === have) return { changed: false, ...(deferred ? { deferred } : {}) };
  await charge(desired.filter(command => !existing.some(current => current.name === command.name && (current.type ?? 1) === 1)).map(command => command.name), commandRevision(revision, want));
  // Charge once per desired revision and UTC day, before its first attempted write.
  const answer = await rest.put<RawApplicationCommand[] | null>(path, { body: desired, retries: 0 });
  const kept = Array.isArray(answer) ? commandsKey(answer.filter(command => command.type !== CommandType.PRIMARY_ENTRY_POINT)) : null;
  if (kept !== null && kept !== want) settled.set(key, { revision, sent: want, kept });
  else settled.delete(key);
  return { changed: true, ...(deferred ? { deferred } : {}) };
}

/** A set of commands, compared in any order. */
function commandsKey(defs: Array<{ name: string; description: string; options?: RawCommandOptionDef[]; type?: number; contexts?: number[] | null; integration_types?: number[] | null; default_member_permissions?: string | null }>): string {
  // Installed to servers only, when Discord leaves integration_types out.
  return JSON.stringify(defs.map((d) => [d.type ?? 1, JSON.stringify(d.contexts ?? null), JSON.stringify(d.integration_types ?? [0]), canonical(d)]).sort());
}

/**
 * The users, roles and channels Discord resolved, as events carry them (`Resolved`): names and avatars (a member's display
 * name and server avatar first, what anyone in the server sees), never more of anyone's profile. Undefined when there are none.
 */
export function readResolved(resolved: RawResolved | undefined, guild?: Snowflake | null): Resolved | undefined {
  if (!resolved) return undefined;
  const out: Resolved = {};
  const users = Object.values(resolved.users ?? {});
  if (users.length) {
    out.users = Object.fromEntries(users.map((user) => {
      const member = resolved.members?.[user.id];
      return [user.id, { id: user.id, name: displayName(user, member), avatar: avatarUrl(user, member, guild), ...(user.bot ? { bot: true } : {}) }];
    }));
  }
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

/**
 * A bring-your-own app's command and its options from an interaction's data, in the shape `CommandEvent` carries, and
 * its `group` when it is a group's (`/mod ban`: the top-level name is the group's).
 */
export function readTopLevel(name: string | undefined, options: Array<{ name: string; type: number; value?: unknown; options?: unknown[] }> | undefined, resolved?: RawResolved): { name: string; group?: string; options: OptionValues } | null {
  if (!name) return null;
  if (options?.[0]?.type === OptionType.SUB_COMMAND) {
    const sub = readSubcommand(options, resolved);
    return sub && { ...sub, group: name };
  }
  const values: OptionValues = {};
  for (const o of options ?? []) {
    if (o.type === OptionType.SUB_COMMAND || o.type === OptionType.SUB_COMMAND_GROUP) return null;
    const value = optionValue(o, resolved);
    if (value !== undefined) values[o.name] = value;
  }
  return { name, options: values };
}

/**
 * Text as Discord keeps it: without the invisible characters it drops from descriptions and choices, emoji variation
 * selectors ("🖍️" comes back "🖍") and zero-width joiners ("🐈‍⬛" comes back "🐈⬛"), and the other zero-width ones.
 */
const unvaried = <T,>(text: T): T => (typeof text === "string" ? text.replace(INVISIBLE, "") as T : text);

/**
 * The fields that matter for a diff, in a stable shape, so Discord's defaults, extra fields and rewrites don't look
 * like changes: invisible characters dropped (`unvaried`), and an attachment's file types as a set (Discord answers
 * them in an order of its own, not the same each time). Without these, an app's commands were overwritten at every check.
 */
export function canonical(def: { name: string; description: string; options?: RawCommandOptionDef[]; default_member_permissions?: string | null }): string {
  const options = (os: RawCommandOptionDef[] | undefined): unknown =>
    os?.length
      ? os.map((o) => ({
          type: o.type,
          name: o.name,
          description: unvaried(o.description),
          required: o.type === OptionType.SUB_COMMAND || o.type === OptionType.SUB_COMMAND_GROUP ? undefined : !!o.required,
          choices: o.choices?.length ? o.choices.map((c) => ({ name: unvaried(c.name), value: unvaried(c.value) })) : undefined,
          autocomplete: o.autocomplete || undefined,
          file_types: o.file_types?.length ? [...o.file_types].sort() : undefined,
          channel_types: o.channel_types?.length ? [...o.channel_types].sort((a, b) => a - b) : undefined,
          options: options(o.options),
        }))
      : undefined;
  return JSON.stringify({ name: def.name, description: unvaried(def.description), options: options(def.options), permissions: def.default_member_permissions ?? null });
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
    const publicGuilds = await this.#directory.publicGuilds(bot);
    const bound = await this.#directory.botGuilds(bot);
    // One short statement removes all scopes the page worker covers, without waiting for Discord work.
    const queued = new Set((await this.#directory.serverCommands?.deferGuilds(null, [...new Set([...bound, ...publicGuilds])]))?.queued ?? []);
    const others = new Set(publicGuilds.filter(guild => !queued.has(guild)));
    const guilds = bound.filter(guild => !queued.has(guild) && !others.has(guild));
    for (const guild of others) void this.syncGuild(guild, bot, "bulk").catch(error => console.error(JSON.stringify({ type: "public_command_sync_failed", bot, guild, error: (error as Error).message })));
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
  async syncGuild(guild: Snowflake, bot?: string, lane: CommandWorkLane = "interactive"): Promise<SyncResult> {
    return this.#run(guild, bot, false, lane);
  }

  /** The durable worker is the only shared-app page-command writer. */
  syncPageCommands(guild: Snowflake): Promise<SyncResult> { return this.#run(guild, undefined, true); }

  async #run(guild: Snowflake, bot: string | undefined, pages: boolean, lane: CommandWorkLane = "interactive"): Promise<SyncResult> {
    // Take a lane before the local lock, so an interactive sync can pass queued bulk work for this same guild.
    if (pages) return this.#directory.withCommandLock
      ? this.#directory.withCommandLock(this.#applicationId, guild, directory => this.#locked(guild, () => this.#sync(guild, bot, directory, true)), lane)
      : commandWork(() => this.#locked(guild, () => this.#sync(guild, bot, this.#directory, true)), lane);
    // Bulk eligibility reads take the lane too: a public release must not fill the pool before its writes queue.
    const store = this.#directory.serverCommands;
    const run = async (inLane: boolean): Promise<SyncResult | null> => {
      const revision = await store?.queueRevision(null, guild) ?? null;
      const deferred = await store?.deferGuilds(null, [guild]);
      if (deferred?.creates_deferred.includes(guild)) return null;
      if (deferred?.queued.includes(guild)) return { guild, created: [], updated: [], deleted: [], unchanged: [], errors: [] };
      const write = () => this.#locked(guild, async () => {
        try { return await this.#sync(guild, bot, this.#directory, false); }
        finally { await store?.requeueChanged(null, guild, revision); }
      });
      return inLane ? write() : commandWork(write, lane);
    };
    const result = await (lane === "bulk" ? commandWork(() => run(true), lane) : run(false));
    // Release the lane before taking the cross-node page lock; it owns its own lane slot.
    return result ?? this.#run(guild, bot, true, lane);
  }

  #locked(guild: Snowflake, work: () => Promise<SyncResult>): Promise<SyncResult> {
    const run = (this.#locks.get(guild) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.#locks.set(guild, run);
    void run.finally(() => {
      if (this.#locks.get(guild) === run) this.#locks.delete(guild);
    }).catch(() => undefined);
    return run;
  }

  async #sync(guild: Snowflake, bot: string | undefined, directory: BotDirectory, pages: boolean): Promise<SyncResult> {
    const result: SyncResult = { guild, created: [], updated: [], deleted: [], unchanged: [], errors: [] };
    const createRetry = pages ? await directory.serverCommands?.createRetry?.(null, guild) : null;
    const desired = new Map<string, { def: CommandDef; fallback: CommandDef | null; owner: string; revision: string; page?: { bot: string; revision: number; error: string | null }; carriesPage: boolean; createError: string | null }>();
    const keep = new Set<string>();
    const pageResults: Array<{ bot: string; revision: number; error: string | null }> = [];
    for (const { bot } of await directory.guildBots(guild)) {
      try {
        const manifest = await directory.manifest(bot.id);
        const page = pages ? await directory.serverCommands?.get(bot.id, guild) : null;
        const merged = mergeServerCommands(manifest ?? {}, page?.commands ?? []);
        const def = manifest && botCommand(bot, manifest, merged.commands);
        const status = page ? { bot: bot.id, revision: page.revision, error: merged.error } : undefined;
        if (status) pageResults.push(status);
        if (def) desired.set(def.name, { def, owner: bot.id, fallback: botCommand(bot, manifest!),
          revision: commandRevision(page?.revision, manifest?.commands), page: status, carriesPage: merged.commands.length > 0,
          createError: createRetry && merged.commands.length && deferredServerCommandCreate(page?.sync_error) ? page!.sync_error : null });
      } catch (error) {
        result.errors.push({ bot: bot.id, error: error instanceof Error ? error.message : String(error) });
        keep.add(bot.name);
      }
    }
    let retry: unknown;
    try {
      const base = `/applications/${this.#applicationId}/guilds/${guild}/commands`;
      const existing = (await this.#rest.get<RawApplicationCommand[]>(base)) ?? [];
      const byName = new Map(existing.map(c => [c.name, c]));
      for (const command of existing) {
        if (desired.has(command.name) || keep.has(command.name)) continue;
        await this.#rest.delete(`${base}/${command.id}`);
        GUILD_SETTLED.delete(JSON.stringify([this.#applicationId, guild, command.name]));
        result.deleted.push(command.name);
      }
      for (const { def, fallback, owner, revision, page, carriesPage, createError } of desired.values()) {
        const current = byName.get(def.name);
        // A daily create refusal leaves existing commands and every bot's manifest work available now.
        const deferCreate = !current && page && createError;
        if (deferCreate) {
          page.error = createError;
          if (!fallback) continue;
        }
        const body = deferCreate && fallback ? fallback : def;
        const key = JSON.stringify([this.#applicationId, guild, def.name]);
        if (GUILD_SETTLED.get(key)?.revision !== revision) GUILD_SETTLED.delete(key);
        const want = canonical(body), have = current && canonical(current);
        const memo = GUILD_SETTLED.get(key);
        if (current && (current.type ?? 1) === 1 && (have === want || (memo?.sent === want && memo.kept === have))) {
          result.unchanged.push(def.name);
          continue;
        }
        const write = async (body: CommandDef) => {
          if (!current && !fallback && page) await directory.serverCommands?.chargeCreate(page.bot, guild);
          return current
            ? this.#rest.patch<RawApplicationCommand | null>(`${base}/${current.id}`, { body, retries: 0 })
            : this.#rest.post<RawApplicationCommand | null>(base, { body, retries: 0 });
        };
        try {
          const answer = await write(body);
          if (answer && canonical(answer) !== want) GUILD_SETTLED.set(key, { revision, sent: want, kept: canonical(answer) });
          else GUILD_SETTLED.delete(key);
          (current ? result.updated : result.created).push(def.name);
        } catch (error) {
          if (!pages || missingCommandGuild(error)) throw error;
          if (error instanceof DiscordApiError && error.code === 30034) retry = error;
          else if (!retry || (refusedPageCommands(retry) && retry.code !== 30034)) retry = error;
          if (!page) { result.errors.push({ bot: owner, error: (error as Error).message }); continue; }
          page.error = (error as Error).message;
          GUILD_SETTLED.delete(key);
          // A bot's page set cannot hold its manifest or the server's later bots behind.
          if (carriesPage && refusedPageCommands(error) && !missingCommandGuild(error)) {
            try {
              if (fallback) await write(fallback);
              else if (current) await this.#rest.delete(`${base}/${current.id}`, { retries: 0 });
            } catch (failure) {
              page.error += `; without page commands: ${(failure as Error).message}`;
              if (failure instanceof DiscordApiError && failure.code === 30034) retry = failure;
              else if (!retry || (refusedPageCommands(retry) && retry.code !== 30034)) retry = failure;
            }
          }
        }
      }
      for (const page of pageResults) await directory.serverCommands?.synced(page.bot, guild, page.revision, page.error);
    } catch (error) {
      for (const page of pageResults) await directory.serverCommands?.failed(page.bot, guild, page.revision, (error as Error).message);
      if (!missingCommandGuild(error)) throw error;
      console.log(JSON.stringify({ type: "guild_sync_skipped", guild, bot: bot ?? null, status: error.status, code: error.code }));
      return { ...result, skipped: error.message };
    }
    // Let the worker classify the failure after every bot has been attempted and its status recorded.
    if (retry) throw retry;
    return result;
  }
}

/**
 * The subcommand and its options from an interaction's data, in the shape `CommandEvent` carries, and its `group` when
 * it is in one (`/mochi mod ban`).
 */
export function readSubcommand(options: Array<{ name: string; type: number; value?: unknown; options?: unknown[] }> | undefined, resolved?: RawResolved): { name: string; group?: string; options: OptionValues } | null {
  const first = options?.[0];
  if (first?.type === OptionType.SUB_COMMAND_GROUP) {
    const inner = readSubcommand(first.options as typeof options, resolved);
    return inner && !inner.group ? { ...inner, group: first.name } : null;
  }
  const sub = first;
  if (!sub || sub.type !== OptionType.SUB_COMMAND) return null;
  const values: OptionValues = {};
  for (const o of (sub.options ?? []) as Array<{ name: string; type: number; value?: unknown }>) {
    const value = optionValue(o, resolved);
    if (value !== undefined) values[o.name] = value;
  }
  return { name: sub.name, options: values };
}
