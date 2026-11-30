import { randomBytes } from "node:crypto";
import { transaction, type Db } from "../db.ts";
import { writeOpsEvent } from "./events.ts";

type ScanAccount = { id: string; name: string };
type ScanAccountAction = { action: "list" } | { action: "create" | "remove"; name: string };
type ScanAccountResult = { account: ScanAccount | null; changed: boolean } | { accounts: ScanAccount[] } | { error: string };

export function scanAccountAction(input: unknown): ScanAccountAction | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { action, name, ...extra } = input as Record<string, unknown>;
  if (Object.keys(extra).length) return null;
  if (action === "list" && name === undefined) return { action };
  if ((action !== "create" && action !== "remove") || typeof name !== "string") return null;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 100 || /\p{Cc}/u.test(trimmed)) return null;
  return { action, name: trimmed };
}

export async function manageScanAccount(db: Db, request: ScanAccountAction, node?: string): Promise<ScanAccountResult> {
  const { action } = request;
  return transaction(db, async sql => {
    if (action === "list") {
      const { rows: accounts } = await sql.query<ScanAccount>(`
        select user_id as id, name from scan_accounts order by name`);
      await writeOpsEvent(sql, "scan_account", null, { action, changed: false }, node ?? null);
      return { accounts };
    }

    const { name } = request;
    // Serialize create and remove even before this name has an account row to lock.
    await sql.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`scan-account:${name}`]);
    const { rows } = await sql.query<ScanAccount>(`
      select u.id, a.name from scan_accounts a join users u on u.id = a.user_id where a.name = $1 for update of u`, [name]);
    let account = rows[0] ?? null;
    let changed = false;
    if (action === "create" && !account) {
      account = { id: `scan_${randomBytes(16).toString("hex")}`, name };
      await sql.query("insert into users (id, name) values ($1, $2)", [account.id, name]);
      await sql.query("insert into scan_accounts (user_id, name) values ($1, $2)", [account.id, name]);
      changed = true;
    }
    if (action === "remove" && account) {
      // The user lock also blocks a concurrent bot or Discord app creation through its owner foreign key.
      const { rows: [resources] } = await sql.query<{ owned: boolean }>(`
        select exists (select 1 from app_bots where owner = $1) or exists (select 1 from discord_apps where owner = $1) as owned`, [account.id]);
      if (resources.owned) {
        await writeOpsEvent(sql, "scan_account", account.id, { action, changed: false, reason: "owns_resources" }, node ?? null);
        return { error: "scan account owns bots or Discord apps" };
      }
      // Pending OAuth codes carry the owner in JSON and have no grant foreign key.
      await sql.query("delete from mcp_tokens where kind = 'code' and data->>'owner' = $1", [account.id]);
      await sql.query("delete from scan_login_tokens where user_id = $1", [account.id]);
      await sql.query("delete from scan_accounts where user_id = $1", [account.id]);
      // Sessions and OAuth grants cascade from the user. Access and refresh tokens cascade from grants.
      await sql.query("delete from users where id = $1", [account.id]);
      changed = true;
    }
    await writeOpsEvent(sql, "scan_account", account?.id ?? null, { action, changed }, node ?? null);
    return { account, changed };
  });
}
