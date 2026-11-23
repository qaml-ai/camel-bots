import { createHash } from "node:crypto";
import { ConfigPatchSchema, CopyTestSettingsSchema, type CopyTestSettings } from "../runtime/config-schema.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import type { BotManifest, ConfigChangedEvent } from "../types.ts";
import { configValuesTooLarge, isPickerField, isServerField, layerValueProblem, resolveConfigLayers, sameConfigValue, type BotConfigView, type ConfigOverrides, type ConfigPatch, type ConfigSchema, type ConfigValues, type TestSetting } from "../shared/bot-config.ts";
import { ApiError, badRequest } from "../api/http.ts";
import { limitHit } from "../ops/limit-hits.ts";

export const previewConfigScope = (generation: number) => `preview:${generation}`;
type TestSettingsCopy = CopyTestSettings | { keys: string[]; hash: string };
export type ConfigEdit = ConfigPatch | TestSettingsCopy;
type ConfigDeclaration = { schema: ConfigSchema; version: string };
const conflict = () => new ApiError(409, "config_conflict", "Configuration or code changed. Reload the settings and try again.");

/**
 * Whether binding `b` is a current installation: its app (the shared app's `discord_guilds`, or its own app's
 * `app_guilds`) is still in that server. A server with no row yet counts as installed; a known departed app does not.
 * One rule for configGuilds, installedBots and the guild layer's read.
 */
const INSTALLED = `coalesce(case when d.app is null then g.installed else a.installed end, true)`;
const INSTALLED_FROM = `discord_bindings b join discord_bots d on d.bot = b.bot
    left join discord_guilds g on g.guild = b.guild and d.app is null
    left join app_guilds a on a.guild = b.guild and a.app = d.app`;

/** The bot's bindings, independent of which servers its owner belongs to. A known departed app is excluded. */
export async function configGuilds(sql: Pick<Sql, "query">, bot: string, lock = false): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await sql.query<{ id: string; name: string }>(`select b.guild as id, coalesce(a.name, g.name, b.guild) as name
    from ${INSTALLED_FROM}
    where b.bot = $1 and ${INSTALLED}
    order by name, b.guild ${lock ? "for share of b" : ""}`, [bot]);
  return rows;
}

/** One installation, with the same app-presence and name rules as configGuilds. */
export async function configGuild(sql: Pick<Sql, "query">, bot: string, guild: string): Promise<{ id: string; name: string } | null> {
  const { rows } = await sql.query<{ id: string; name: string }>(`select b.guild as id, coalesce(a.name, g.name, b.guild) as name
    from ${INSTALLED_FROM}
    where b.bot = $1 and ${INSTALLED} and b.guild = $2
    order by name, b.guild`, [bot, guild]);
  return rows[0] ?? null;
}

/** Only installations in the person's Discord list, in configGuilds order. */
export async function configGuildsAmong(sql: Pick<Sql, "query">, bot: string, guildIds: string[]): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await sql.query<{ id: string; name: string }>(`select b.guild as id, coalesce(a.name, g.name, b.guild) as name
    from ${INSTALLED_FROM}
    where b.bot = $1 and ${INSTALLED} and b.guild = any($2)
    order by name, b.guild`, [bot, guildIds]);
  return rows;
}

/** The bots currently installed in `guild` (configGuilds' rule, from the server's side), with their owners. */
export async function installedBots(sql: Pick<Sql, "query">, guild: string): Promise<Array<{ bot: string; owner: string; guildName: string }>> {
  const { rows } = await sql.query<{ bot: string; owner: string; guildName: string }>(`select distinct on (b.bot) b.bot, o.owner, coalesce(a.name, g.name, b.guild) as "guildName"
    from ${INSTALLED_FROM} join app_bots o on o.bot = b.bot
    where b.guild = $1 and ${INSTALLED}
    order by b.bot`, [guild]);
  return rows;
}

/**
 * Who saved settings. The caller authorized it (src/api/guild-access.ts for the web); `BotConfig.update` only rechecks
 * what its lock can see. `camel`: a camel account (`id` is users.id); `discord`: a Discord user acting in Discord
 * (`id` is their Discord id). `owner` edits bot defaults and owner servers; `manager` one server's server fields.
 */
export interface ConfigActor { kind: "camel" | "discord"; id: string; rights: "owner" | "manager" }

type ConfigRow = { overrides: ConfigOverrides; revision: number };
const emptyRow = (): ConfigRow => ({ overrides: {}, revision: 0 });
/** A values map of the schema's server fields only: what a manager may see and change. */
const serverOnly = (schema: ConfigSchema, values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).filter(([name]) => schema[name] && isServerField(schema[name]!)));
/** The keys whose value differs between two resolved snapshots (a key only one side has counts too). */
const changedBetween = (before: ConfigValues, after: ConfigValues) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => !sameConfigValue(before[name], after[name]));

/**
 * Queue a configChanged event (src/app/inbox.ts) under `prefix:${revision}`, as every event_inbox row is keyed, unless the
 * same (bot, scope, guild) has one no node has taken yet: then that row takes the merged change instead, its earliest
 * `oldValues` with this save's values, revision and actor, so a manager flipping a field makes the owner's bot run once
 * rather than once per save. `for update`: a node claiming the row at the same moment (its sweep's `skip locked`) gets
 * one side or the other, never half a row; if it claimed it first, the WHERE no longer matches and a new row goes in.
 */
async function queueConfigChanged(sql: Sql, prefix: string, event: ConfigChangedEvent): Promise<void> {
  const { rows: [waiting] } = await sql.query<{ key: string; events: ConfigChangedEvent[] }>(`select key, events from event_inbox
    where key like $1 and done_at is null and node is null and session is null order by created_at, key limit 1 for update`,
    [`${prefix.replace(/[\\%_]/g, match => `\\${match}`)}:%`]);
  const previous = waiting?.events.length === 1 ? waiting.events[0] : undefined;
  if (!waiting || previous?.kind !== "configChanged" || previous.bot !== event.bot || previous.scope !== event.scope || previous.guild !== event.guild) {
    await sql.query("insert into event_inbox (key, events) values ($1, $2)", [`${prefix}:${event.revision}`, JSON.stringify([event])]);
    return;
  }
  const merged: ConfigChangedEvent = { ...event, oldValues: previous.oldValues, changedKeys: changedBetween(previous.oldValues, event.newValues) };
  if (!merged.changedKeys.length) { await sql.query("delete from event_inbox where key = $1", [waiting.key]); return; }
  await sql.query("update event_inbox set events = $2 where key = $1", [waiting.key, JSON.stringify([merged])]);
}

function view(schema: ConfigSchema, schemaVersion: string, base: ConfigRow, layer?: ConfigRow, guild?: string): BotConfigView {
  const resolved = resolveConfigLayers(schema, base.overrides, layer?.overrides);
  const names = Object.keys(schema).filter(name => !guild || isServerField(schema[name]!));
  const project = <T>(values: Record<string, T>) => Object.fromEntries(names.filter(name => Object.hasOwn(values, name)).map(name => [name, values[name]!])) as Record<string, T>;
  return { schema: project(schema), ...resolved, values: project(resolved.values), overrides: project(resolved.overrides),
    inheritedValues: project(resolved.inheritedValues), sources: project(resolved.sources), resetKeys: resolved.resetKeys.filter(name => names.includes(name)),
    revision: layer?.revision ?? base.revision, baseRevision: base.revision, schemaVersion, guild: guild ?? null, guilds: [], overflowingGuilds: [] };
}

/** Read both bot-wide rows and the current test generation in one snapshot. */
async function testSettingsRows(sql: Pick<Sql, "query">, bot: string) {
  const { rows: [row] } = await sql.query<{ test: ConfigOverrides | null; live: ConfigOverrides | null }>(`
    select t.overrides as test, l.overrides as live from app_bots b
    left join bot_config t on t.bot = b.bot and t.scope = 'preview:' || b.preview_generation
    left join bot_config l on l.bot = b.bot and l.scope = 'live' where b.bot = $1`, [bot]);
  return row;
}

export async function testSettings(sql: Pick<Sql, "query">, bot: string, { schema }: ConfigDeclaration): Promise<TestSetting[]> {
  if (!Object.keys(schema).length) return [];
  const row = await testSettingsRows(sql, bot);
  if (!row?.test) return [];
  const { overrides } = resolveConfigLayers(schema, row.test);
  const { values } = resolveConfigLayers(schema, row.live ?? {});
  return Object.entries(schema).flatMap(([key, field]) => {
    if (isPickerField(field) || !Object.hasOwn(overrides, key) || sameConfigValue(overrides[key], values[key])) return [];
    return [{ key, field, value: overrides[key], live: values[key] }];
  });
}

/** Whether all the selected bot-wide settings already have their current test values. */
export async function testSettingsAreLive(sql: Pick<Sql, "query">, bot: string, { schema }: ConfigDeclaration, keys: string[]): Promise<boolean> {
  const row = await testSettingsRows(sql, bot);
  if (!row) return false;
  const test = resolveConfigLayers(schema, row.test ?? {}).values;
  const live = resolveConfigLayers(schema, row.live ?? {}).values;
  return keys.every(key => Object.hasOwn(schema, key) && !isPickerField(schema[key]!) && sameConfigValue(live[key], test[key]));
}

const testSettingsConflict = () => new ApiError(409, "config_conflict", "Test settings changed. Reload and try again.");
export const copyKeys = (copy: TestSettingsCopy) => "keys" in copy ? copy.keys : copy.settings.map(setting => setting.key);

/** Keep the selection in request order, including when the released schema lists the fields in a different order. */
export function selectedTestSettings(offer: TestSetting[], keys: string[]): TestSetting[] {
  const offered = new Map(offer.map(setting => [setting.key, setting]));
  return keys.map(key => {
    const setting = offered.get(key);
    if (!setting) throw testSettingsConflict();
    return setting;
  });
}

/** Keep the values out of the OAuth URL. Include the live value the selection would replace. */
export function testSettingsHash(settings: TestSetting[]): string {
  return createHash("sha256").update(JSON.stringify(settings.map(({ key, value, live }) => [key, value, live])))
    .digest().subarray(0, 16).toString("base64url");
}

async function copyTestPatch(sql: Sql, bot: string, live: ConfigDeclaration, revision: number, copy: TestSettingsCopy): Promise<ConfigPatch> {
  if (live.version === "0") throw new ApiError(409, "not_published", "Publish the bot before copying test settings.");
  const selected = selectedTestSettings(await testSettings(sql, bot, live), copyKeys(copy));
  const matches = "settings" in copy
    ? selected.every((setting, i) => sameConfigValue(setting.value, copy.settings[i].value))
    : testSettingsHash(selected) === copy.hash;
  if (!matches) throw testSettingsConflict();
  return { values: Object.fromEntries(selected.map(({ key, value }) => [key, value])), revision, schemaVersion: live.version };
}

export class BotConfig {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  /** Both layers come from one Postgres snapshot. */
  private async rows(bot: string, scope: string, guild?: string, installedOnly = false) {
    const { rows: [row] } = await this.db.query(`select c.overrides, c.revision, c2.overrides as guild_overrides, c2.revision as guild_revision
      from (select 1) seed left join bot_config c on c.bot = $1 and c.scope = $2
      left join bot_guild_config c2 on c2.bot = $1 and c2.scope = $2 and c2.guild = $3 and (not $4::boolean or exists (
        select 1 from ${INSTALLED_FROM} where b.bot = $1 and b.guild = $3 and ${INSTALLED}
      ))`, [bot, scope, guild ?? null, installedOnly]);
    return { base: row?.revision === null ? emptyRow() : { overrides: row.overrides, revision: row.revision },
      layer: guild ? row?.guild_revision === null ? emptyRow() : { overrides: row.guild_overrides, revision: row.guild_revision } : undefined };
  }

  async read(bot: string, scope: string, schema: ConfigSchema, schemaVersion: string, guild?: string): Promise<BotConfigView> {
    const { base, layer } = await this.rows(bot, scope, guild);
    return view(schema, schemaVersion, base, layer, guild);
  }

  /** One layer's stored overrides (a server's, or the bot-wide ones): what a save's new picker ids are measured against. */
  async stored(bot: string, scope: string, guild?: string): Promise<ConfigOverrides> {
    const { base, layer } = await this.rows(bot, scope, guild);
    return (layer ?? base).overrides;
  }

  async snapshot(bot: string, scope: string, schema: ConfigSchema = {}, guild?: string | null, requireInstalled = false) {
    if (!Object.keys(schema).length) return {};
    const { base, layer } = await this.rows(bot, scope, guild ?? undefined, requireInstalled);
    return resolveConfigLayers(schema, base.overrides, layer?.overrides).values;
  }

  async update(options: {
    bot: string; actor: ConfigActor; scope: string; patch: ConfigEdit; guild?: string;
    // Called under the bot lock. Live schemas also hold a lock on the release pointer until commit.
    declaration: (sql: Sql) => Promise<ConfigDeclaration & { notify: boolean; activeGuilds?: string[] }>;
  }): Promise<BotConfigView> {
    const { bot, actor, scope, guild, declaration } = options;
    const edit = "keys" in options.patch ? { keys: options.patch.keys, hash: options.patch.hash }
      : "settings" in options.patch ? CopyTestSettingsSchema.parse(options.patch) : ConfigPatchSchema.parse(options.patch);
    if (!("values" in edit)) {
      if (guild || scope !== "live") throw badRequest("Test settings can only be copied to the live bot's defaults.");
    } else if (guild && edit.baseRevision === undefined) throw badRequest("Server settings need baseRevision. Reload the settings and try again.");
    return transaction(this.db, async sql => {
      // `for no key update`: this transaction never changes app_bots' key columns, and a plain `for update` would make
      // child tables' foreign-key inserts (preview_runs', say) wait on the bot's row for the whole save.
      const { rows: [locked] } = await sql.query<{ owner: string }>("select owner from app_bots where bot = $1 for no key update", [bot]);
      if (!locked) throw new ApiError(404, "not_found", "No such bot");
      // The caller decided who may write. Under the lock, recheck only what the database knows (bot-config.md, "Who can
      // see and edit"): an owner still owns the bot, or still collaborates on it (a shared bot, src/api/sharing.ts: they
      // count as owners here); a manager writes one live server's fields, never defaults or previews.
      const works = actor.kind === "camel" && (locked.owner === actor.id
        || !!(await sql.query("select 1 from bot_collaborators where bot = $1 and person = $2", [bot, actor.id])).rowCount);
      if (actor.rights === "owner" && !works) throw new ApiError(404, "not_found", "No such bot");
      if (actor.rights === "manager" && (!guild || scope !== "live")) throw new ApiError(403, "not_allowed", "Server managers can change only that server's settings");
      // A live server's installation is rechecked here; the share lock keeps the binding until commit.
      if (guild && scope === "live" && !(await configGuilds(sql, bot, true)).some(choice => choice.id === guild)) {
        throw new ApiError(404, "not_found", "The bot is not installed in that server");
      }
      if (guild && scope === "live" && actor.rights === "owner" && (await sql.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount) {
        throw new ApiError(403, "not_a_manager", "You need Manage Server or Administrator in that server");
      }
      const declared = await declaration(sql);
      const { schema, version, notify, activeGuilds } = declared;
      await sql.query("insert into bot_config (bot, scope) values ($1, $2) on conflict do nothing", [bot, scope]);
      const { rows: [base] } = await sql.query<ConfigRow>("select overrides, revision from bot_config where bot = $1 and scope = $2 for update", [bot, scope]);
      let row = base!;
      if (guild) {
        await sql.query("insert into bot_guild_config (bot, scope, guild) values ($1, $2, $3) on conflict do nothing", [bot, scope, guild]);
        const { rows: [found] } = await sql.query<ConfigRow>("select overrides, revision from bot_guild_config where bot = $1 and scope = $2 and guild = $3 for update", [bot, scope, guild]);
        row = found!;
      }
      // The same bot lock serializes preview resets, preview edits and live writes. Read the offer after taking it.
      const patch = "values" in edit ? edit : ConfigPatchSchema.parse(await copyTestPatch(sql, bot, declared, base!.revision, edit));
      if (row.revision !== patch.revision || version !== patch.schemaVersion || (guild && base!.revision !== patch.baseRevision)) throw conflict();
      const before = resolveConfigLayers(schema, base!.overrides, guild ? row.overrides : undefined).values;
      const overrides: ConfigOverrides = patch.resetAll ? {} : { ...row.overrides };
      for (const [name, value] of Object.entries(patch.values)) {
        if (!Object.hasOwn(schema, name)) throw badRequest(`Configuration ${name}: no such option`);
        const field = schema[name]!;
        if (guild && !isServerField(field)) throw badRequest(`Configuration ${name}: this option only has a bot-wide value`);
        if (value === null) { delete overrides[name]; continue; }
        const problem = layerValueProblem(field, value, !!guild);
        if (problem) {
          if (typeof value === "string" && value.length > 8000) limitHit("bot_config_value", bot, null, 8000);
          throw badRequest(`Configuration ${name}: ${problem}`);
        }
        overrides[name] = { type: field.type, value };
      }
      const resolved = resolveConfigLayers(schema, guild ? base!.overrides : overrides, guild ? overrides : undefined, false);
      // A manager's check counts server fields only: bot-only values are the owner's, and a refusal must not tell the
      // manager how large they are. The owner's saves count every value, as they always have.
      const manager = actor.rights === "manager";
      if (configValuesTooLarge(manager ? serverOnly(schema, resolved.values) : resolved.values) || configValuesTooLarge(manager ? serverOnly(schema, overrides) : overrides)) {
        limitHit("bot_config_bytes", bot, null, 32 * 1024);
        throw badRequest("Configuration must fit 32 KiB including its server overrides. Shorten values or reset unused overrides; keep documents in bot storage.");
      }
      // A bot-wide save is not refused because a server's merge would overflow: that would let a manager block the
      // owner. The servers that would overflow are named in the view instead, and reads of them fall back
      // (resolveConfigLayers bounds the fallback) so their events still run.
      let overflowingGuilds: string[] = [];
      if (!guild) {
        // Dormant live servers, and preview servers other than the selected one, do not constrain today's defaults.
        const applicable = activeGuilds ?? (scope === "live" ? (await configGuilds(sql, bot, true)).map(choice => choice.id) : undefined);
        const { rows } = await sql.query<{ guild: string; overrides: ConfigOverrides }>("select guild, overrides from bot_guild_config where bot = $1 and scope = $2 and ($3::text[] is null or guild = any($3::text[])) order by guild", [bot, scope, applicable ?? null]);
        overflowingGuilds = rows.filter(row => configValuesTooLarge(resolveConfigLayers(schema, overrides, row.overrides, false).values)).map(row => row.guild);
      }
      const changedKeys = Object.keys(schema).filter(name => !sameConfigValue(before[name], resolved.values[name]));
      if (JSON.stringify(overrides) === JSON.stringify(row.overrides)) return view(schema, version, base!, guild ? row : undefined, guild);
      const revision = row.revision + 1;
      if (guild) {
        await sql.query("update bot_guild_config set overrides = $4, revision = $5 where bot = $1 and scope = $2 and guild = $3", [bot, scope, guild, JSON.stringify(overrides), revision]);
        await sql.query(`insert into bot_guild_config_audit (bot, scope, guild, revision, base_revision, schema_version, actor, actor_kind, actor_rights, old_values, new_values, changed_keys)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [bot, scope, guild, revision, base!.revision, version, actor.id, actor.kind, actor.rights, JSON.stringify(before), JSON.stringify(resolved.values), changedKeys]);
      } else {
        await sql.query("update bot_config set overrides = $3, revision = $4 where bot = $1 and scope = $2", [bot, scope, JSON.stringify(overrides), revision]);
        await sql.query(`insert into bot_config_audit (bot, scope, revision, schema_version, actor, actor_kind, actor_rights, old_values, new_values, changed_keys)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [bot, scope, revision, version, actor.id, actor.kind, actor.rights, JSON.stringify(before), JSON.stringify(resolved.values), changedKeys]);
      }
      if (notify && changedKeys.length) {
        const event: ConfigChangedEvent = { kind: "configChanged", bot, guild: guild ?? null, scope: guild ? "guild" : "bot", baseRevision: guild ? base!.revision : revision,
          channel: null, user: { id: actor.id, name: "" }, actor: { ...actor }, at: Date.now(), revision, oldValues: before, newValues: resolved.values, changedKeys };
        await queueConfigChanged(sql, `config:${bot}:${scope}:${guild ?? "bot"}`, event);
      }
      const next = { overrides, revision };
      return { ...view(schema, version, guild ? base! : next, guild ? next : undefined, guild), overflowingGuilds };
    });
  }
}

export async function liveConfigDeclaration(sql: Pick<Sql, "query">, bot: string) {
  const { rows: [row] } = await sql.query(`select r.version, v.manifest, v.handlers from bot_releases r
    join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1 for share of r`, [bot]);
  const manifest: BotManifest = row?.manifest ?? {};
  return { schema: manifest.config ?? {}, version: String(row?.version ?? 0), notify: !row?.handlers || row.handlers.includes("configChanged") };
}
