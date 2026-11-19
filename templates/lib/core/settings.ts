// Per-server settings: what modules declare (types.ts, Setting), stored as one JSON row per server and module with only
// what staff changed, read once per event for every module (one query), checked against the declarations on the way
// out so a value that no longer fits (a setting's kind changed) falls back to its default.
import type { ChannelKind, Json } from "camel-bots";
import type { Scope } from "./scope.ts";
import type { AnyModule, IdRules, IdsCheck, Setting, SettingCheck, SettingValues, Settings } from "./module.ts";
import { isBusy } from "./guard.ts";
import { channelMention, fitText, formatDuration, formatNumber, parseDuration, roleMention } from "./text.ts";
import { canonicalZone } from "./time.ts";

type Stored = Record<string, Record<string, Json>>;

/** What staff changed in a server, by module: read once per event. */
async function stored(scope: Scope, guild: string): Promise<Stored> {
  const cached = scope.settings.get(guild);
  if (cached) return cached;
  const rows = await scope.ctx.sql.query<{ module: string; value: string }>("select module, value from core_settings where guild = ?", guild);
  const found: Stored = {};
  for (const row of rows) {
    try { found[row.module] = JSON.parse(row.value); } catch { found[row.module] = {}; }
  }
  scope.settings.set(guild, found);
  return found;
}

/** A module's settings in a server: each one stored, or its default. */
export async function readSettings<S extends Settings>(scope: Scope, module: AnyModule, guild: string): Promise<SettingValues<S>> {
  let mine = (await stored(scope, guild))[module.id] ?? {};
  if (scope.serverStorage && scope.guild === null && (module.sharedSettings || module.id === "core")) {
    const [row] = await scope.ctx.shared.sql.query<{ value: string }>("select value from core_settings where guild = ? and module = ?", guild, module.id);
    mine = row ? JSON.parse(row.value) : {};
  }
  const values: Record<string, unknown> = {};
  for (const [key, setting] of Object.entries(module.settings ?? {}) as Array<[string, Setting]>) {
    values[key] = cleanValue(setting, mine[key]) ?? defaultValue(setting);
  }
  return values as SettingValues<S>;
}

/** A row of core's own kept with a server's settings (raid mode's), read with them: null when there is none. */
export async function readRow(scope: Scope, guild: string, name: string): Promise<Record<string, Json> | null> {
  if (scope.serverStorage && scope.guild === null && name === "core") {
    const [row] = await scope.ctx.shared.sql.query<{ value: string }>("select value from core_settings where guild = ? and module = ?", guild, name);
    return row ? JSON.parse(row.value) : null;
  }
  return (await stored(scope, guild))[name] ?? null;
}

export async function writeRow(scope: Scope, guild: string, name: string, value: object): Promise<void> {
  await scope.ctx.sql.exec(
    "insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value",
    guild, name, JSON.stringify(value),
  );
  if (scope.serverStorage && (name === "core" || scope.modules.some(module => module.id === name && module.sharedSettings))) {
    await scope.ctx.shared.sql.exec(
      "insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value",
      guild, name, JSON.stringify(name === "core" ? { timezone: (value as Record<string, unknown>).timezone } : value),
    );
  }
  (await stored(scope, guild))[name] = JSON.parse(JSON.stringify(value)) as Record<string, Json>;
}

/** Store one setting's value (checked): throws, saying why, when it doesn't fit. */
export async function writeSetting(scope: Scope, module: AnyModule, guild: string, key: string, value: unknown): Promise<void> {
  const setting = (module.settings as Settings | undefined)?.[key];
  if (!setting) throw new Error(`${module.id} has no setting ${key}`);
  const clean = cleanValue(setting, value);
  if (clean === undefined) throw new Error(`${setting.label}: that value doesn't fit (${describeKind(setting)})`);
  const all = await stored(scope, guild);
  const mine = { ...(all[module.id] ?? {}), [key]: clean };
  await writeRow(scope, guild, module.id, mine);
  all[module.id] = mine;
}

/** The kinds /settings' form takes typed (the rest are pickers and switches). */
const TYPED: ReadonlyArray<Setting["kind"]> = ["number", "duration", "text", "timezone"];

/**
 * One of a module's own settings checked as /settings checks it (core.checkSetting, for a page's settings method):
 * the clean value, ready for setSetting, or one sentence for the person saying what it takes. A string for a number,
 * a time, a text or a time zone is read as the form reads what people type (empty is the default, "10m" is ten
 * minutes); a list is up to the picker's most. An unknown key is a no, as /settings says it. Its shape only: a channel
 * or a role is any id (checkSettingIn checks it is the server's, as Discord's pickers only offer the server's).
 */
export function checkSetting(module: AnyModule, key: string, value: unknown): SettingCheck {
  const settings = (module.settings ?? {}) as Settings;
  const setting = Object.hasOwn(settings, key) ? settings[key] : undefined;
  if (!setting) return { ok: false, words: "That setting is gone." };
  if (typeof value === "string" && (TYPED.includes(setting.kind) || !value.trim())) {
    const typed = parseTyped(setting, value);
    return "error" in typed ? { ok: false, words: typed.error } : { ok: true, value: typed.value };
  }
  const many = setting.kind === "channels" || setting.kind === "roles";
  const clean = many && Array.isArray(value) && new Set(value).size > Math.min(setting.max ?? 25, 25) ? undefined : cleanValue(setting, value);
  return clean === undefined ? { ok: false, words: takes(setting.label, allowed(setting)) } : { ok: true, value: clean };
}

/**
 * checkSetting, then for a channel or role setting a read of the server (core.checkSettingIn, once per save in a page's
 * settings method): every id is the server's, a channel one the bot can see and of the setting's channelTypes. Ids the
 * setting holds already are taken without a read (they were checked when they were saved, by /settings' pickers or
 * here), so saving a list again costs nothing. New ids are looked up in one listing: listChannels (no threads), or
 * listRoles. One a listing doesn't have is read on its own, one at a time, stopping at the first that isn't the
 * server's: getChannel (a thread counts where the setting takes threads; it needs `channels` or `manageChannels`, so
 * without either a new thread is refused), or getRole where listRoles is refused (a module with neither roles nor
 * moderation, a public link's server that didn't allow them). listRoles lists every role, so one it lacks is no
 * role of the server's. Never @everyone (the server's id), nor a role Discord marks managed (a bot's or an
 * integration's own), as /settings' role picker offers: listRoles and getRole both say managed. A wait is thrown, as
 * any.
 */
export async function checkSettingIn(scope: Scope, module: AnyModule, guild: string, key: string, value: unknown): Promise<SettingCheck> {
  const checked = checkSetting(module, key, value);
  if (!checked.ok) return checked;
  const setting = (module.settings as Settings)[key]!;
  if (setting.kind !== "channel" && setting.kind !== "channels" && setting.kind !== "role" && setting.kind !== "roles") return checked;
  const listOf = (picked: unknown) => (Array.isArray(picked) ? picked as string[] : typeof picked === "string" ? [picked] : []);
  const held = new Set(listOf((await readSettings(scope, module, guild) as Record<string, unknown>)[key]));
  const ids = listOf(checked.value).filter(id => !held.has(id));
  if (!ids.length) return checked;
  // As /settings' pickers offer: a channel of the setting's types; a role never @everyone, nor a bot's or an
  // integration's own.
  const channels = setting.kind === "channel" || setting.kind === "channels";
  const miss = await firstMiss(scope, guild, channels ? "channel" : "role", ids, channels ? { channelTypes: setting.channelTypes } : {});
  return miss ? { ok: false, words: takes(setting.label, allowedIn(setting)) } : checked;
}

/** Why an id isn't one the rules take: not the server's (or hidden from the bot), a channel of another kind, @everyone, a managed role. */
type IdMiss = "missing" | "type" | "everyone" | "managed";

/**
 * checkSettingIn's and checkIdsIn's reads: why the first of `ids` that isn't this server's (by `rules`) isn't, or null
 * when every one is. Channels: one listChannels (no threads), then each id it lacks read alone with getChannel (a
 * refusal, such as another server's, one the bot can't see or no `channels`, is a miss), stopping at the first miss.
 * Roles: @everyone (the server's id) with no read, then one listRoles, which lists every role, or where it is refused
 * (neither roles nor moderation, a public link's server that didn't allow them) getRole for each, stopping at the first
 * miss; both say managed. A wait is thrown, as any.
 */
async function firstMiss(scope: Scope, guild: string, kind: "channel" | "role", ids: readonly string[], rules: IdRules): Promise<IdMiss | null> {
  const discord = scope.ctx.discord;
  if (kind === "channel") {
    const types = rules.channelTypes?.length ? rules.channelTypes : null;
    const listed = new Map<string, string>((await discord.listChannels(guild)).map(channel => [channel.id, channel.type]));
    for (const id of ids) {
      let type = listed.get(id);
      if (type === undefined) {
        try {
          const channel = await discord.getChannel(id);
          if (channel.guild === guild) type = channel.type;
        } catch (error) { if (isBusy(error)) throw error; }
      }
      if (!type) return "missing";
      if (types && !types.includes(type as ChannelKind)) return "type";
    }
    return null;
  }
  if (rules.everyone !== true && ids.includes(guild)) return "everyone";
  let listed: ReadonlyMap<string, boolean> | null;
  try {
    listed = new Map((await discord.listRoles(guild)).map(role => [role.id, role.managed]));
  } catch (error) {
    if (isBusy(error)) throw error;
    listed = null;
  }
  for (const id of ids) {
    const role = listed ? (listed.has(id) ? { managed: listed.get(id) } : null) : await discord.getRole(guild, id);
    if (!role) return "missing";
    if (role.managed === true && rules.managed !== "allow") return "managed";
  }
  return null;
}

/**
 * Ids that aren't a setting's (a module's own table's: a position's roles), checked as checkSettingIn checks a
 * setting's new ids (core.checkIdsIn). None is held here, so every id is read, with the same reads and rules
 * (firstMiss); the rules are the options: `channelTypes`, and for roles `everyone` (refused unless true) and `managed`
 * ("refuse" by default, or "allow"). At most MOST_IDS different ids, as a picker takes. The words are one sentence
 * saying why the first miss is one.
 */
export async function checkIdsIn(scope: Scope, guild: string, kind: "channel" | "role", ids: readonly string[], options: IdRules = {}): Promise<IdsCheck> {
  if (kind !== "channel" && kind !== "role") throw new Error(`checkIdsIn: kind is "channel" or "role", not ${JSON.stringify(kind)}`);
  if (!Array.isArray(ids)) throw new Error("checkIdsIn: ids is a list of ids");
  const unique = [...new Set(ids)];
  // As many as a picker takes: more would be one read each, past what an event may make.
  if (unique.length > MOST_IDS) return { ok: false, words: `Pick at most ${MOST_IDS} ${kind}s.` };
  const it = unique.length > 1 ? `One of those ${kind}s` : `That ${kind}`;
  // Something that isn't a Discord id is no channel or role of the server's, with no read.
  const miss = unique.some(id => typeof id !== "string" || !ID.test(id)) ? "missing" : unique.length ? await firstMiss(scope, guild, kind, unique, options) : null;
  switch (miss) {
    case null: return { ok: true };
    case "missing": return { ok: false, words: kind === "channel" ? `${it} isn't in this server, or the bot can't see it.` : `${it} isn't in this server.` };
    case "type": {
      const types = options.channelTypes ?? [];
      return { ok: false, words: `${it} isn't ${/^[aeiou]/.test(types[0] ?? "") ? "an" : "a"} ${either(types)} channel.` };
    }
    case "everyone": return { ok: false, words: "@everyone can't be picked here." };
    case "managed": return { ok: false, words: `${it} belongs to a bot or an integration, so it can't be picked here.` };
  }
}

/** The most ids checkIdsIn takes at once: a picker's most. */
const MOST_IDS = 25;

/** "text", "text or voice", "text, voice or thread". */
const either = (items: readonly string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} or ${items.at(-1)}` : items[0] ?? "");

/** What a channel or role setting takes in the server, as the end of a sentence: "a role of this server, or none". */
function allowedIn(setting: Setting): string {
  const types = (setting.kind === "channel" || setting.kind === "channels") && setting.channelTypes?.length ? setting.channelTypes : null;
  const kinds = types ? ` (${either(types)})` : "";
  const most = Math.min((setting.kind === "channels" || setting.kind === "roles" ? setting.max : undefined) ?? 25, 25);
  switch (setting.kind) {
    case "channel": return `a channel of this server that the bot can see${kinds}, or none`;
    case "channels": return `up to ${most} channels of this server that the bot can see${kinds}`;
    case "role": return "a role of this server, or none";
    case "roles": return `up to ${most} roles of this server`;
    default: return allowed(setting);
  }
}

/** A page's refusal for a setting, one plain sentence (no colon join): "Log channel takes a channel, or none." */
const takes = (label: string, what: string) => `${label} takes ${what}.`;

/** What a setting takes, as the end of a sentence for the person: "a channel, or none". */
function allowed(setting: Setting): string {
  switch (setting.kind) {
    case "channel": return "a channel, or none";
    case "role": return "a role, or none";
    case "channels": return `up to ${Math.min(setting.max ?? 25, 25)} channels`;
    case "roles": return `up to ${Math.min(setting.max ?? 25, 25)} roles`;
    default: return describeKind(setting);
  }
}

export function defaultValue(setting: Setting): Json {
  switch (setting.kind) {
    case "channel": case "role": return null;
    case "channels": case "roles": return [];
    default: return setting.default;
  }
}

const ID = /^\d{17,20}$/;

/** A value as the setting takes it, or undefined when it doesn't fit (then its default is used). */
export function cleanValue(setting: Setting, value: unknown): Json | undefined {
  if (value === undefined) return undefined;
  switch (setting.kind) {
    case "channel": case "role":
      return value === null || (typeof value === "string" && ID.test(value)) ? value : undefined;
    case "channels": case "roles": {
      if (!Array.isArray(value) || !value.every(id => typeof id === "string" && ID.test(id))) return undefined;
      return [...new Set(value as string[])].slice(0, setting.max ?? 25);
    }
    case "toggle": return typeof value === "boolean" ? value : undefined;
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value) || value < setting.min || value > setting.max) return undefined;
      return setting.integer && !Number.isInteger(value) ? undefined : value;
    }
    case "duration": {
      if (typeof value !== "number" || !Number.isFinite(value) || value < (setting.min ?? 0) || value > (setting.max ?? Infinity)) return undefined;
      return Math.round(value);
    }
    case "text": return typeof value === "string" && value.length <= (setting.max ?? 1000) ? value : undefined;
    case "choice": return typeof value === "string" && Object.hasOwn(setting.choices, value) ? value : undefined;
    case "timezone": return typeof value === "string" ? canonicalZone(value) ?? undefined : undefined;
  }
}

/**
 * What someone typed in the settings form, as the setting's value, or what is wrong with it: the sentence a page gets
 * from checkSetting ("Daily limit takes a whole number from 1 to 10."), so /settings and a page say one thing. Empty is
 * the default.
 */
export function parseTyped(setting: Setting, typed: string): { value: Json } | { error: string } {
  const text = typed.trim();
  if (!text) return { value: defaultValue(setting) };
  const refused = { error: takes(setting.label, allowed(setting)) };
  let fits: Json | undefined;
  if (setting.kind === "number") fits = cleanValue(setting, Number(text.replace(/,/g, "")));
  else if (setting.kind === "duration") {
    const ms = parseDuration(text);
    fits = ms === null ? undefined : cleanValue(setting, ms);
  } else if (setting.kind === "text" || setting.kind === "timezone") fits = cleanValue(setting, text);
  return fits === undefined ? refused : { value: fits };
}

/** What the setting takes, for help lines and errors: "a number from 1 to 10". */
export function describeKind(setting: Setting): string {
  switch (setting.kind) {
    case "number": return `${setting.integer ? "a whole number" : "a number"} from ${formatNumber(setting.min)} to ${formatNumber(setting.max)}`;
    case "duration": {
      const range = setting.min !== undefined && setting.max !== undefined ? ` (${formatDuration(setting.min)} to ${formatDuration(setting.max)})` : "";
      return `a time like 30s, 5m, 2h or 1d${range}`;
    }
    case "text": return `text, ${setting.max ?? 1000} characters at most`;
    case "choice": return `one of ${Object.keys(setting.choices).join(", ")}`;
    case "timezone": return "a time zone like Europe/London or America/New_York, or a big city near you";
    case "toggle": return "on or off";
    case "channels": case "roles": return `up to ${setting.max ?? 25}`;
    default: return "one";
  }
}

/** A setting's value as people read it in the panel: "#general", "On", "2m". */
export function showValue(setting: Setting, value: unknown): string {
  switch (setting.kind) {
    case "channel": return typeof value === "string" ? channelMention(value) : setting.empty ?? "None";
    case "role": return typeof value === "string" ? roleMention(value) : setting.empty ?? "None";
    case "channels": return Array.isArray(value) && value.length ? value.map(id => channelMention(String(id))).join(", ") : "None";
    case "roles": return Array.isArray(value) && value.length ? value.map(id => roleMention(String(id))).join(", ") : "None";
    case "toggle": return value ? "On" : "Off";
    case "number": return formatNumber(Number(value));
    case "duration": return formatDuration(Number(value));
    case "choice": return setting.choices[String(value)] ?? String(value);
    case "text": return value ? `“${fitText(String(value), 120)}”` : "(empty)";
    case "timezone": return String(value);
  }
}
