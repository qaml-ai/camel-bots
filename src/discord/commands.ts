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

import type { BotManifest, Snowflake } from "../types.ts";
import { Limits, OptionType, type RawApplicationCommand, type RawCommandOptionDef } from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import type { DiscordRest } from "./rest.ts";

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

const COMMAND_NAME = /^[a-z0-9_-]{1,32}$/;
const OPTION_TYPES: Record<ManifestOption["type"], number> = {
  string: OptionType.STRING,
  integer: OptionType.INTEGER,
  number: OptionType.NUMBER,
  boolean: OptionType.BOOLEAN,
  user: OptionType.USER,
  channel: OptionType.CHANNEL,
};

export interface CommandDef {
  type: 1;
  name: string;
  description: string;
  options: RawCommandOptionDef[];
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
    }
  }
  return problems;
}

function optionDef(option: ManifestOption): RawCommandOptionDef {
  return {
    type: OPTION_TYPES[option.type],
    name: option.name,
    description: option.description,
    ...(option.required ? { required: true } : {}),
    ...(option.choices ? { choices: option.choices.map((c) => ({ name: c.name, value: c.value })) } : {}),
  };
}

function characters(def: { name: string; description: string; options?: RawCommandOptionDef[]; choices?: Array<{ name: string; value: string | number }> }): number {
  let n = def.name.length + def.description.length;
  for (const o of def.options ?? []) n += characters(o);
  for (const c of def.choices ?? []) n += c.name.length + String(c.value).length;
  return n;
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
  };
  const total = characters(def);
  if (total > Limits.commandTotal) throw new ManifestError([`the commands' names, descriptions and choices add up to ${total} characters; Discord's limit is ${Limits.commandTotal}`]);
  return def;
}

/** The fields that matter for a diff, in a stable shape, so Discord's defaults and extra fields don't look like changes. */
function canonical(def: { name: string; description: string; options?: RawCommandOptionDef[] }): string {
  const options = (os: RawCommandOptionDef[] | undefined): unknown =>
    os?.length
      ? os.map((o) => ({
          type: o.type,
          name: o.name,
          description: o.description,
          required: o.type === OptionType.SUB_COMMAND || o.type === OptionType.SUB_COMMAND_GROUP ? undefined : !!o.required,
          choices: o.choices?.length ? o.choices.map((c) => ({ name: c.name, value: c.value })) : undefined,
          options: options(o.options),
        }))
      : undefined;
  return JSON.stringify({ name: def.name, description: def.description, options: options(def.options) });
}

export interface SyncResult {
  guild: Snowflake;
  created: string[];
  updated: string[];
  deleted: string[];
  unchanged: string[];
  /** Bots whose manifest couldn't be registered (their registered command, if any, is left alone). */
  errors: Array<{ bot: string; error: string }>;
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

  /** On a release (or rollback) of a bot: sync every guild it is bound to. */
  async registerBot(bot: string): Promise<SyncResult[]> {
    const results: SyncResult[] = [];
    for (const guild of await this.#directory.botGuilds(bot)) results.push(await this.syncGuild(guild));
    return results;
  }

  /** Make a guild's registered commands match its bound bots' released manifests. One sync per guild at a time. */
  syncGuild(guild: Snowflake): Promise<SyncResult> {
    const run = (this.#locks.get(guild) ?? Promise.resolve()).catch(() => undefined).then(() => this.#sync(guild));
    this.#locks.set(guild, run);
    void run.finally(() => {
      if (this.#locks.get(guild) === run) this.#locks.delete(guild);
    }).catch(() => undefined);
    return run;
  }

  async #sync(guild: Snowflake): Promise<SyncResult> {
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
    const existing = (await this.#rest.get<RawApplicationCommand[]>(base)) ?? [];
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
export function readSubcommand(options: Array<{ name: string; type: number; value?: unknown; options?: unknown[] }> | undefined): { name: string; options: Record<string, string | number | boolean> } | null {
  const sub = options?.[0];
  if (!sub || sub.type !== OptionType.SUB_COMMAND) return null;
  const values: Record<string, string | number | boolean> = {};
  for (const o of (sub.options ?? []) as Array<{ name: string; value?: unknown }>) {
    if (typeof o.value === "string" || typeof o.value === "number" || typeof o.value === "boolean") values[o.name] = o.value;
  }
  return { name: sub.name, options: values };
}
