import { ConfigPatchSchema } from "../runtime/config-schema.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import type { BotManifest, ConfigChangedEvent } from "../types.ts";
import { configValueProblem, configValuesTooLarge, isServerField, resolveConfigLayers, type BotConfigView, type ConfigOverrides, type ConfigPatch, type ConfigSchema } from "../shared/bot-config.ts";
import { ApiError, badRequest } from "../api/http.ts";
import { limitHit } from "../ops/limit-hits.ts";

export const previewConfigScope = (generation: number) => `preview:${generation}`;
const conflict = () => new ApiError(409, "config_conflict", "Configuration or code changed. Reload the settings and try again.");

/** The bot's bindings, independent of which servers its owner belongs to. A known departed app is excluded. */
export async function configGuilds(sql: Pick<Sql, "query">, bot: string, lock = false): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await sql.query<{ id: string; name: string }>(`select b.guild as id, coalesce(a.name, g.name, b.guild) as name
    from discord_bindings b join discord_bots d on d.bot = b.bot
    left join discord_guilds g on g.guild = b.guild and d.app is null
    left join app_guilds a on a.guild = b.guild and a.app = d.app
    where b.bot = $1 and coalesce(case when d.app is null then g.installed else a.installed end, true)
    order by name, b.guild ${lock ? "for share of b" : ""}`, [bot]);
  return rows;
}

type ConfigRow = { overrides: ConfigOverrides; revision: number };
const emptyRow = (): ConfigRow => ({ overrides: {}, revision: 0 });
function view(schema: ConfigSchema, schemaVersion: string, base: ConfigRow, layer?: ConfigRow, guild?: string): BotConfigView {
  const resolved = resolveConfigLayers(schema, base.overrides, layer?.overrides);
  const names = Object.keys(schema).filter(name => !guild || isServerField(schema[name]!));
  const project = <T>(values: Record<string, T>) => Object.fromEntries(names.filter(name => Object.hasOwn(values, name)).map(name => [name, values[name]!])) as Record<string, T>;
  return { schema: project(schema), ...resolved, values: project(resolved.values), overrides: project(resolved.overrides),
    inheritedValues: project(resolved.inheritedValues), sources: project(resolved.sources), resetKeys: resolved.resetKeys.filter(name => names.includes(name)),
    revision: layer?.revision ?? base.revision, baseRevision: base.revision, schemaVersion, guild: guild ?? null, guilds: [] };
}

export class BotConfig {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  /** Both layers come from one Postgres snapshot. */
  private async rows(bot: string, scope: string, guild?: string, installedOnly = false) {
    const { rows: [row] } = await this.db.query(`select c.overrides, c.revision, g.overrides as guild_overrides, g.revision as guild_revision
      from (select 1) seed left join bot_config c on c.bot = $1 and c.scope = $2
      left join bot_guild_config g on g.bot = $1 and g.scope = $2 and g.guild = $3 and (not $4::boolean or exists (
        select 1 from discord_bindings b join discord_bots d on d.bot = b.bot
        left join discord_guilds s on s.guild = b.guild and d.app is null
        left join app_guilds a on a.guild = b.guild and a.app = d.app
        where b.bot = $1 and b.guild = $3 and coalesce(case when d.app is null then s.installed else a.installed end, true)
      ))`, [bot, scope, guild ?? null, installedOnly]);
    return { base: row?.revision === null ? emptyRow() : { overrides: row.overrides, revision: row.revision },
      layer: guild ? row?.guild_revision === null ? emptyRow() : { overrides: row.guild_overrides, revision: row.guild_revision } : undefined };
  }

  async read(bot: string, scope: string, schema: ConfigSchema, schemaVersion: string, guild?: string): Promise<BotConfigView> {
    const { base, layer } = await this.rows(bot, scope, guild);
    return view(schema, schemaVersion, base, layer, guild);
  }

  async snapshot(bot: string, scope: string, schema: ConfigSchema = {}, guild?: string | null, requireInstalled = false) {
    if (!Object.keys(schema).length) return {};
    const { base, layer } = await this.rows(bot, scope, guild ?? undefined, requireInstalled);
    return resolveConfigLayers(schema, base.overrides, layer?.overrides).values;
  }

  async update(options: {
    bot: string; actor: string; scope: string; patch: ConfigPatch; guild?: string;
    // Called under the bot lock. Live schemas also hold a lock on the release pointer until commit.
    declaration: (sql: Sql) => Promise<{ schema: ConfigSchema; version: string; notify: boolean; activeGuilds?: string[] }>;
  }): Promise<BotConfigView> {
    const { bot, actor, scope, guild, declaration } = options;
    const patch = ConfigPatchSchema.parse(options.patch);
    if (guild && patch.baseRevision === undefined) throw badRequest("Server settings need baseRevision. Reload the settings and try again.");
    return transaction(this.db, async sql => {
      // `for no key update`: this transaction never changes app_bots' key columns, and a plain `for update` would make
      // child tables' foreign-key inserts (preview_runs', say) wait on the bot's row for the whole save.
      const owned = await sql.query("select bot from app_bots where bot = $1 and owner = $2 for no key update", [bot, actor]);
      if (!owned.rows.length) throw new ApiError(404, "not_found", "No such bot");
      const { schema, version, notify, activeGuilds } = await declaration(sql);
      await sql.query("insert into bot_config (bot, scope) values ($1, $2) on conflict do nothing", [bot, scope]);
      const { rows: [base] } = await sql.query<ConfigRow>("select overrides, revision from bot_config where bot = $1 and scope = $2 for update", [bot, scope]);
      let row = base!;
      if (guild) {
        await sql.query("insert into bot_guild_config (bot, scope, guild) values ($1, $2, $3) on conflict do nothing", [bot, scope, guild]);
        const { rows: [found] } = await sql.query<ConfigRow>("select overrides, revision from bot_guild_config where bot = $1 and scope = $2 and guild = $3 for update", [bot, scope, guild]);
        row = found!;
      }
      if (row.revision !== patch.revision || version !== patch.schemaVersion || (guild && base!.revision !== patch.baseRevision)) throw conflict();
      const before = resolveConfigLayers(schema, base!.overrides, guild ? row.overrides : undefined).values;
      const overrides: ConfigOverrides = patch.resetAll ? {} : { ...row.overrides };
      for (const [name, value] of Object.entries(patch.values)) {
        if (!Object.hasOwn(schema, name)) throw badRequest(`Configuration ${name}: no such option`);
        const field = schema[name]!;
        if (guild && !isServerField(field)) throw badRequest(`Configuration ${name}: this option only has a bot-wide value`);
        if (value === null) { delete overrides[name]; continue; }
        const problem = configValueProblem(field, value);
        if (problem) {
          if (typeof value === "string" && value.length > 8000) limitHit("bot_config_value", bot, null, 8000);
          throw badRequest(`Configuration ${name}: ${problem}`);
        }
        overrides[name] = { type: field.type, value };
      }
      const resolved = resolveConfigLayers(schema, guild ? base!.overrides : overrides, guild ? overrides : undefined, false);
      let tooLarge = configValuesTooLarge(resolved.values) || configValuesTooLarge(overrides);
      if (!guild && !tooLarge) {
        // Dormant live servers, and preview servers other than the selected one, do not constrain today's defaults.
        const applicable = activeGuilds ?? (scope === "live" ? (await configGuilds(sql, bot, true)).map(choice => choice.id) : undefined);
        const { rows } = await sql.query<{ overrides: ConfigOverrides }>("select overrides from bot_guild_config where bot = $1 and scope = $2 and ($3::text[] is null or guild = any($3::text[]))", [bot, scope, applicable ?? null]);
        tooLarge = rows.some(row => configValuesTooLarge(resolveConfigLayers(schema, overrides, row.overrides, false).values));
      }
      if (tooLarge) {
        limitHit("bot_config_bytes", bot, null, 32 * 1024);
        throw badRequest("Configuration must fit 32 KiB including its server overrides. Shorten values or reset unused overrides; keep documents in bot storage.");
      }
      const changedKeys = Object.keys(schema).filter(name => before[name] !== resolved.values[name]);
      if (JSON.stringify(overrides) === JSON.stringify(row.overrides)) return view(schema, version, base!, guild ? row : undefined, guild);
      const revision = row.revision + 1;
      if (guild) {
        await sql.query("update bot_guild_config set overrides = $4, revision = $5 where bot = $1 and scope = $2 and guild = $3", [bot, scope, guild, JSON.stringify(overrides), revision]);
        await sql.query(`insert into bot_guild_config_audit (bot, scope, guild, revision, base_revision, schema_version, actor, old_values, new_values, changed_keys)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [bot, scope, guild, revision, base!.revision, version, actor, JSON.stringify(before), JSON.stringify(resolved.values), changedKeys]);
      } else {
        await sql.query("update bot_config set overrides = $3, revision = $4 where bot = $1 and scope = $2", [bot, scope, JSON.stringify(overrides), revision]);
        await sql.query(`insert into bot_config_audit (bot, scope, revision, schema_version, actor, old_values, new_values, changed_keys)
          values ($1,$2,$3,$4,$5,$6,$7,$8)`, [bot, scope, revision, version, actor, JSON.stringify(before), JSON.stringify(resolved.values), changedKeys]);
      }
      if (notify && changedKeys.length) {
        const event: ConfigChangedEvent = { kind: "configChanged", bot, guild: guild ?? null, scope: guild ? "guild" : "bot", baseRevision: guild ? base!.revision : revision,
          channel: null, user: { id: actor, name: "" }, at: Date.now(), revision, oldValues: before, newValues: resolved.values, changedKeys };
        await sql.query("insert into event_inbox (key, events) values ($1, $2)", [`config:${bot}:${scope}:${guild ?? "bot"}:${revision}`, JSON.stringify([event])]);
      }
      const next = { overrides, revision };
      return view(schema, version, guild ? base! : next, guild ? next : undefined, guild);
    });
  }
}

export async function liveConfigDeclaration(sql: Pick<Sql, "query">, bot: string) {
  const { rows: [row] } = await sql.query(`select r.version, v.manifest, v.handlers from bot_releases r
    join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1 for share of r`, [bot]);
  const manifest: BotManifest = row?.manifest ?? {};
  return { schema: manifest.config ?? {}, version: String(row?.version ?? 0), notify: !row?.handlers || row.handlers.includes("configChanged") };
}
