import { ConfigPatchSchema } from "../runtime/config-schema.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import type { BotManifest, ConfigChangedEvent } from "../types.ts";
import { configValueProblem, configValuesTooLarge, resolveConfig, type BotConfigView, type ConfigOverrides, type ConfigPatch, type ConfigSchema } from "../shared/bot-config.ts";
import { ApiError, badRequest } from "../api/http.ts";
import { limitHit } from "../ops/limit-hits.ts";

export const previewConfigScope = (generation: number) => `preview:${generation}`;
export class BotConfig {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  async read(bot: string, scope: string, schema: ConfigSchema, schemaVersion: string): Promise<BotConfigView> {
    const { rows } = await this.db.query("select overrides, revision from bot_config where bot = $1 and scope = $2", [bot, scope]);
    return { schema, ...resolveConfig(schema, rows[0]?.overrides), revision: rows[0]?.revision ?? 0, schemaVersion };
  }

  async snapshot(bot: string, scope: string, schema: ConfigSchema = {}) {
    if (!Object.keys(schema).length) return {};
    return (await this.read(bot, scope, schema, "")).values;
  }

  async update(options: {
    bot: string; actor: string; scope: string; patch: ConfigPatch;
    // Called under the bot lock. Live schemas also hold a lock on the release pointer until commit.
    declaration: (sql: Sql) => Promise<{ schema: ConfigSchema; version: string; notify: boolean }>;
  }): Promise<BotConfigView> {
    const { bot, actor, scope, declaration } = options;
    const patch = ConfigPatchSchema.parse(options.patch);
    return transaction(this.db, async sql => {
      // Recheck ownership inside the transaction, serializing concurrent writes and deletion.
      const owned = await sql.query("select bot from app_bots where bot = $1 and owner = $2 for update", [bot, actor]);
      if (!owned.rows.length) throw new ApiError(404, "not_found", "No such bot");
      const { schema, version, notify } = await declaration(sql);
      await sql.query("insert into bot_config (bot, scope) values ($1, $2) on conflict do nothing", [bot, scope]);
      const { rows: [row] } = await sql.query("select overrides, revision from bot_config where bot = $1 and scope = $2 for update", [bot, scope]);
      if (row.revision !== patch.revision || version !== patch.schemaVersion) throw new ApiError(409, "config_conflict", "Configuration or code changed. Reload the settings and try again.");
      const before = resolveConfig(schema, row.overrides).values;
      const overrides: ConfigOverrides = patch.resetAll ? {} : { ...row.overrides };
      for (const [name, value] of Object.entries(patch.values)) {
        if (!Object.hasOwn(schema, name)) throw badRequest(`Configuration ${name}: no such option`);
        if (value === null) { delete overrides[name]; continue; }
        const field = schema[name]!;
        const problem = configValueProblem(field, value);
        if (problem) {
          if (typeof value === "string" && value.length > 8000) limitHit("bot_config_value", bot, null, 8000);
          throw badRequest(`Configuration ${name}: ${problem}`);
        }
        overrides[name] = { type: field.type, value };
      }
      const resolved = resolveConfig(schema, overrides, false);
      if (configValuesTooLarge(resolved.values) || configValuesTooLarge(overrides)) {
        limitHit("bot_config_bytes", bot, null, 32 * 1024);
        throw badRequest("Configuration must fit 32 KiB. Shorten values or reset unused overrides; keep documents in bot storage.");
      }
      const changedKeys = Object.keys(schema).filter(name => before[name] !== resolved.values[name]);
      if (JSON.stringify(overrides) === JSON.stringify(row.overrides)) return { schema, ...resolved, revision: row.revision, schemaVersion: version };
      const revision = row.revision + 1;
      await sql.query("update bot_config set overrides = $3, revision = $4 where bot = $1 and scope = $2", [bot, scope, JSON.stringify(overrides), revision]);
      await sql.query(`insert into bot_config_audit (bot, scope, revision, schema_version, actor, old_values, new_values, changed_keys)
        values ($1,$2,$3,$4,$5,$6,$7,$8)`, [bot, scope, revision, version, actor, JSON.stringify(before), JSON.stringify(resolved.values), changedKeys]);
      if (notify && changedKeys.length) {
        const event: ConfigChangedEvent = { kind: "configChanged", bot, guild: null, channel: null, user: { id: actor, name: "" }, at: Date.now(),
          revision, oldValues: before, newValues: resolved.values, changedKeys };
        // The inbox sweeper picks up this unclaimed row after commit; no handler runs in the HTTP request.
        await sql.query("insert into event_inbox (key, events) values ($1, $2)", [`config:${bot}:${revision}`, JSON.stringify([event])]);
      }
      return { schema, ...resolved, revision, schemaVersion: version };
    });
  }
}

export async function liveConfigDeclaration(sql: Pick<Sql, "query">, bot: string) {
  const { rows: [row] } = await sql.query(`select r.version, v.manifest, v.handlers from bot_releases r
    join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1 for share of r`, [bot]);
  const manifest: BotManifest = row?.manifest ?? {};
  return { schema: manifest.config ?? {}, version: String(row?.version ?? 0), notify: !row?.handlers || row.handlers.includes("configChanged") };
}
