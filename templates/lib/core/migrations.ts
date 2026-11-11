// Each module's tables, kept in step with its code. A module lists its SQL in `migrations`, oldest first; every event
// reads core_migrations once (one query), and applies only what a module added since. Never edit or reorder an
// applied migration: add a new one ("alter table leveling_members add column streak integer not null default 0").
import type { Scope } from "./scope.ts";
import { errorText } from "./text.ts";

type Applied = { module: string; count: number; checksum: string };

const CREATE = "create table if not exists core_migrations (module text primary key not null, count integer not null, checksum text not null)";

/** Bring every module's tables up to date. A module whose migration fails is `broken` for this event (logged). */
export async function applyMigrations(scope: Scope, shared = false): Promise<void> {
  const sql = shared ? scope.ctx.shared.sql : scope.ctx.sql;
  let rows: Applied[];
  try {
    rows = await sql.query<Applied>("select module, count, checksum from core_migrations");
  } catch (error) {
    if (!/no such table/i.test(errorText(error))) throw error;
    await sql.exec(CREATE);
    rows = [];
  }
  const applied = new Map(rows.map(row => [row.module, row]));
  for (const module of scope.modules) {
    const list = (shared ? module.sharedMigrations : module.migrations) ?? [];
    const id = shared ? `shared:${module.id}` : module.id;
    const row = applied.get(id);
    const done = Math.min(row?.count ?? 0, list.length);
    if (row && checksum(list.slice(0, done)) !== row.checksum) {
      console.warn(`[${module.id}] a migration that already ran was changed or removed: the database keeps the old one. Add a new migration instead of editing one.`);
      await record(sql, id, done, list);
    }
    if (done >= list.length) continue;
    let count = done;
    for (const statement of list.slice(done)) {
      try {
        await sql.exec(statement);
      } catch (error) {
        // Made already (by the bot's code before it used migrations, say): the migration's work is there.
        if (!/duplicate column name|already exists/i.test(errorText(error))) {
          console.error(`[${module.id}] migration ${count + 1} failed, so its handlers are off until it is fixed: ${errorText(error)}`);
          scope.broken.add(module.id);
          break;
        }
      }
      count++;
    }
    if (count > done) await record(sql, id, count, list);
  }
}

async function record(sql: Scope["ctx"]["sql"], module: string, count: number, list: readonly string[]): Promise<void> {
  await sql.exec(
    "insert into core_migrations (module, count, checksum) values (?, ?, ?) on conflict (module) do update set count = excluded.count, checksum = excluded.checksum",
    module, count, checksum(list.slice(0, count)),
  );
}

/** A short hash of the migrations that ran (FNV-1a): a changed one no longer matches. */
function checksum(statements: readonly string[]): string {
  let hash = 0x811c9dc5;
  const text = statements.join("\n;\n");
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${statements.length}:${(hash >>> 0).toString(16)}`;
}
