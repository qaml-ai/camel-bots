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
        select id, scan_account_name as name from users where scan_account_name is not null order by scan_account_name`);
      await writeOpsEvent(sql, "scan_account", null, { action, changed: false }, node ?? null);
      return { accounts };
    }

    const { name } = request;
    // Serialize create and remove even before this name has an account row to lock.
    await sql.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`scan-account:${name}`]);
    const { rows } = await sql.query<ScanAccount>(`
      select id, scan_account_name as name from users where scan_account_name = $1 for update`, [name]);
    let account = rows[0] ?? null;
    let changed = false;
    if (action === "create" && !account) {
      account = { id: `scan_${randomBytes(16).toString("hex")}`, name };
      await sql.query("insert into users (id, name, scan_account_name) values ($1, $2, $2)", [account.id, name]);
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
      await sql.query("delete from users where id = $1 and scan_account_name = $2", [account.id, name]);
      changed = true;
    }
    await writeOpsEvent(sql, "scan_account", account?.id ?? null, { action, changed }, node ?? null);
    return { account, changed };
  });
}
