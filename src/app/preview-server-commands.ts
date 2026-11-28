import { mergeServerCommands, serverCommand } from "../discord/commands.ts";
import { isDeepStrictEqual } from "node:util";
import { transaction, type Db } from "../db.ts";
import type { BotManifest } from "../types.ts";
import { chargeServerCommandChange, cleanServerCommandText, checkServerCommands, checkServerFormRemoval, checkServerForms, nextServerCommandRevision, refuseServerCommandChanges, SERVER_COMMAND_LIMITS, type ServerCommandSet } from "../discord/server-commands.ts";

export type PreviewCommandWriter = (guild: string, kind: "commands" | "forms", value: unknown) => Promise<ServerCommandSet & { changed: boolean }>;

/** Preview hosts without a persistent store still share an allowance across events and generations. */
export class PreviewCommandLimiter {
  private readonly changes = new Map<string, number[]>();
  private sweepAt = 0;
  take(bot: string, guild: string, now = Date.now()): void {
    if (now >= this.sweepAt) {
      for (const [key, times] of this.changes) if (times.at(-1)! <= now - 3_600_000) this.changes.delete(key);
      this.sweepAt = now + 60_000;
    }
    const key = JSON.stringify([bot, guild]);
    const recent = (this.changes.get(key) ?? []).filter(at => at > now - 3_600_000);
    if (recent.length >= SERVER_COMMAND_LIMITS.changes) refuseServerCommandChanges(bot, Math.max(1, Math.ceil((recent[0]! + 3_600_000 - now) / 60_000)));
    this.changes.set(key, [...recent, now]);
  }
}
export const previewCommandLimiter = new PreviewCommandLimiter();

/** Same validation as live; preview changes never spend a live rate budget or enter the Discord queue. */
export function previewCommandChange(before: ServerCommandSet, kind: "commands" | "forms", value: unknown,
  manifest: Pick<BotManifest, "commands" | "modals">, bot: string): ServerCommandSet & { changed: boolean } {
  value = cleanServerCommandText(value, kind === "commands" ? "Commands" : "Forms");
  if (isDeepStrictEqual(before[kind], value)) return { ...before, changed: false };
  const commands = kind === "commands" ? checkServerCommands(value, manifest, before.forms, bot) : before.commands;
  const forms = kind === "forms" ? checkServerForms(value, bot) : before.forms;
  if (kind === "forms") checkServerFormRemoval(commands, before.forms, forms);
  return { commands, forms, changed: !isDeepStrictEqual(before, { commands, forms }) };
}

/** Retained for this preview generation only, never read from or copied to the live server's settings. */
export class PreviewServerCommands {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  async read(bot: string, generation: number, guild: string): Promise<ServerCommandSet & { revision: number }> {
    const row = (await this.db.query<ServerCommandSet & { revision: string | number }>(
      "select commands, forms, revision from preview_server_commands where bot_id = $1 and generation = $2 and guild_id = $3", [bot, generation, guild])).rows[0];
    return row ? { ...row, revision: Number(row.revision) } : { commands: [], forms: {}, revision: 0 };
  }

  writer(bot: string, generation: number, manifest: Pick<BotManifest, "commands" | "modals">): PreviewCommandWriter {
    return (guild, kind, value) => transaction(this.db, async sql => {
      await sql.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["preview_server_commands", bot, guild])]);
      const before = (await sql.query<ServerCommandSet>("select commands, forms from preview_server_commands where bot_id = $1 and generation = $2 and guild_id = $3", [bot, generation, guild])).rows[0]
        ?? { commands: [], forms: {} };
      const result = previewCommandChange(before, kind, value, manifest, bot);
      if (result.changed) await chargeServerCommandChange(sql, bot, `preview:${guild}`);
      if (result.changed) {
        const rev = nextServerCommandRevision();
        await sql.query(`insert into preview_server_commands (bot_id, generation, guild_id, commands, forms, revision) values ($1, $2, $3, $4, $5, $6::bigint)
          on conflict (bot_id, generation, guild_id) do update set commands = excluded.commands, forms = excluded.forms,
            revision = greatest(coalesce(preview_server_commands.revision, 0) + 1, $6::bigint)`, [bot, generation, guild, JSON.stringify(result.commands), JSON.stringify(result.forms), rev]);
      }
      return result;
    });
  }
}

/** Routing a preview sees its generation's set; execution still gets the bot's original manifest. */
export function previewServerManifest(manifest: BotManifest, set: ServerCommandSet): BotManifest {
  return { ...manifest, commands: [...manifest.commands ?? [], ...mergeServerCommands(manifest, set.commands).commands.map(serverCommand)],
    modals: { ...manifest.modals, ...set.forms } };
}
