import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPool, databaseUrl } from "../src/db.ts";
import { manageScanAccount, scanAccountAction } from "../src/ops/scan-account.ts";
import { adminEndpoint, callOpsAdmin, parseAdminArgs } from "./ops-admin-client.ts";

function accountOf(value: unknown) {
  if (!value || typeof value !== "object" || !("id" in value) || !("name" in value) ||
      typeof value.id !== "string" || typeof value.name !== "string") throw new Error("Invalid account result");
  return { id: value.id, name: value.name };
}

export async function runScanAccount(args: string[], env: NodeJS.ProcessEnv, fetchAdmin = fetch): Promise<number> {
  const parsed = parseAdminArgs(args, env);
  const [command, name, ...extra] = parsed?.positionals ?? [];
  const action = scanAccountAction(name === undefined ? { action: command } : { action: command, name });
  if (!parsed || !action || extra.length) {
    console.error("Usage: node --experimental-strip-types scripts/scan-account.ts [--ops-url <https-url>] create <name> | remove <name> | list");
    return 2;
  }

  if (parsed.opsUrl !== undefined) {
    const url = adminEndpoint(parsed.opsUrl);
    const token = env.OPS_ADMIN_TOKEN?.trim();
    if (!url || !token) {
      console.error("Set an HTTPS ops URL and OPS_ADMIN_TOKEN");
      return 2;
    }
    try {
      const params = action.action === "list" ? {} : { name: action.name };
      const result = await callOpsAdmin(url, token, `scan_account_${action.action}`, params, fetchAdmin);
      if (action.action === "list") {
        if (!Array.isArray(result.accounts)) throw new Error("Invalid account list result");
        console.log(JSON.stringify({ accounts: result.accounts.map(accountOf) }));
      } else {
        if (typeof result.changed !== "boolean") throw new Error("Invalid account change result");
        const account = result.account === null ? null : accountOf(result.account);
        console.log(JSON.stringify({ account, changed: result.changed }));
      }
      return 0;
    } catch {
      console.error("Could not manage scan accounts through the ops admin endpoint.");
      return 1;
    }
  }

  const { DATABASE_URL, DATABASE_HOST } = env;
  if (!DATABASE_URL) {
    console.error("Set OPS_URL and OPS_ADMIN_TOKEN, or DATABASE_URL");
    return 2;
  }
  try {
    const db = createPool(databaseUrl(DATABASE_URL, DATABASE_HOST), { max: 1 });
    const result = await manageScanAccount(db, action).finally(() => db.end());
    if ("error" in result) {
      console.error(result.error);
      return 1;
    }
    console.log(JSON.stringify(result));
    return 0;
  } catch {
    console.error("Could not manage scan accounts. Check the database connection and applied migrations.");
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runScanAccount(process.argv.slice(2), process.env);
}
