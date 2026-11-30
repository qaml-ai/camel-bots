import { open, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPool, databaseUrl, transaction } from "../src/db.ts";
import { mintScanLoginToken } from "../src/api/scan-login-tokens.ts";
import { SCAN_LOGIN_TOKEN } from "../src/api/scan-login-shared.ts";
import { adminEndpoint, callOpsAdmin, parseAdminArgs } from "./ops-admin-client.ts";

function reportMinted(hashPrefix: unknown) {
  const prefix = typeof hashPrefix === "string" && /^[0-9a-f]{12}$/.test(hashPrefix) ? ` (hash prefix ${hashPrefix})` : "";
  console.log(`Wrote a scan login token${prefix}. It expires 15 minutes after minting.`);
}

export async function runScanLogin(args: string[], env: NodeJS.ProcessEnv, fetchAdmin = fetch): Promise<number> {
  const parsed = parseAdminArgs(args, env);
  const [output, ...extra] = parsed?.positionals ?? [];
  if (!parsed || !output || extra.length) {
    console.error("Usage: node --experimental-strip-types scripts/scan-login.ts [--ops-url <https-url>] <new-token-file>");
    return 2;
  }

  if (parsed.opsUrl !== undefined) {
    const url = adminEndpoint(parsed.opsUrl);
    const adminToken = env.OPS_ADMIN_TOKEN?.trim();
    if (!url || !adminToken) {
      console.error("Set an HTTPS ops URL and OPS_ADMIN_TOKEN");
      return 2;
    }
    try {
      const file = await open(output, "wx", 0o600);
      let hashPrefix: unknown;
      try {
        const result = await callOpsAdmin(url, adminToken, "scan_login_mint", {}, fetchAdmin);
        const { token } = result;
        if (typeof token !== "string" || !SCAN_LOGIN_TOKEN.test(token)) throw new Error("Invalid scan token result");
        await file.writeFile(`${token}\n`);
        hashPrefix = result.hashPrefix;
      } catch (error) {
        await unlink(output).catch(() => {});
        throw error;
      } finally {
        await file.close();
      }
      reportMinted(hashPrefix);
      return 0;
    } catch {
      console.error("Could not mint and write a scan login token through the ops admin endpoint.");
      return 1;
    }
  }

  const { DATABASE_URL, DATABASE_HOST, SCAN_LOGIN_SECRET, SCAN_LOGIN_USER } = env;
  if (!DATABASE_URL || !SCAN_LOGIN_SECRET?.trim() || !SCAN_LOGIN_USER?.trim()) {
    console.error("Set OPS_URL and OPS_ADMIN_TOKEN, or DATABASE_URL, SCAN_LOGIN_SECRET and SCAN_LOGIN_USER");
    return 2;
  }
  try {
    const db = createPool(databaseUrl(DATABASE_URL, DATABASE_HOST), { max: 1 });
    const hashPrefix = await transaction(db, async sql => {
      const minted = await mintScanLoginToken(sql, SCAN_LOGIN_SECRET, SCAN_LOGIN_USER.trim(), "scan-login-cli");
      if (!minted) throw new Error("SCAN_LOGIN_USER must identify an active dedicated scan account");
      const { token, hashPrefix } = minted;
      await writeFile(output, `${token}\n`, { mode: 0o600, flag: "wx" });
      return hashPrefix;
    }).finally(() => db.end());
    reportMinted(hashPrefix);
    return 0;
  } catch {
    console.error("Could not mint and write a scan login token. Check the database, migrations, account and token file path.");
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runScanLogin(process.argv.slice(2), process.env);
}
