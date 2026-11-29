import { timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { transaction, type Db } from "../db.ts";
import { writeOpsEvent } from "../ops/events.ts";
import {
  SCAN_LOGIN_HASH, SCAN_LOGIN_HASH_HEADER, SCAN_LOGIN_HEADERS, SCAN_LOGIN_IP_HEADER, SCAN_LOGIN_PROOF_HEADER, scanLoginProof,
} from "./scan-login-shared.ts";
import type { Auth } from "./auth.ts";
import { ClientLimit } from "./client-limit.ts";
import { redeemScanLoginToken } from "./scan-login-tokens.ts";

export type ScanLoginConfig = { secret?: string; user?: string; ips?: string };

const forbidden = () => new Response("forbidden", { status: 403, headers: SCAN_LOGIN_HEADERS });

export function enabledScanLogin(config: ScanLoginConfig, team: readonly string[]) {
  const { secret } = config;
  const user = config.user?.trim();
  const ips = new Set(config.ips?.split(",").map(ip => ip.trim().replace(/\/32$/, "")).filter(isIPv4));
  if (!secret?.trim() || !user || !ips.size || team.includes(user)) return undefined;
  return { secret, user, ips };
}

export function createScanLogin(db: Db, auth: Auth, config: ScanLoginConfig, team: readonly string[], node: string,
  limit = new ClientLimit(10)) {
  const enabled = enabledScanLogin(config, team);
  if (!enabled) return undefined;
  const { secret, user, ips } = enabled;

  return async (request: Request): Promise<Response> => {
    if (new URL(request.url).search) return forbidden();
    const ip = request.headers.get(SCAN_LOGIN_IP_HEADER) ?? "";
    const hash = request.headers.get(SCAN_LOGIN_HASH_HEADER) ?? "";
    const proof = request.headers.get(SCAN_LOGIN_PROOF_HEADER) ?? "";
    if (!ips.has(ip) || (hash !== "" && !SCAN_LOGIN_HASH.test(hash)) || !SCAN_LOGIN_HASH.test(proof)) return forbidden();

    try {
      const expected = await scanLoginProof(secret, ip, hash);
      if (!timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(expected, "hex"))) return forbidden();
      const now = Date.now();
      if (!limit.take(ip, now)) return new Response("too many requests", {
        status: 429, headers: { ...SCAN_LOGIN_HEADERS, "retry-after": String(ClientLimit.retryAfter(now)) },
      });
      if (!hash) return forbidden();

      const cookie = await transaction(db, async sql => {
        const tokenHashPrefix = await redeemScanLoginToken(sql, user, hash);
        if (!tokenHashPrefix) return null;
        const { cookie, id } = await auth.createSession(user, sql);
        await sql.query("update scan_login_tokens set session_id = $2 where token_hash = $1", [hash, id]);
        await writeOpsEvent(sql, "scan_login", user, { ip, tokenHashPrefix }, node);
        return cookie;
      });
      if (!cookie) return forbidden();
      return new Response(null, { status: 303, headers: { ...SCAN_LOGIN_HEADERS, location: "/", "set-cookie": cookie } });
    } catch {
      // The node records the path and status of a 5xx. Keep request and SQL error details out of its logs.
      return new Response("scan login unavailable", { status: 503, headers: SCAN_LOGIN_HEADERS });
    }
  };
}
