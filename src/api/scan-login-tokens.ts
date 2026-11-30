import { randomBytes } from "node:crypto";
import type { Sql } from "../db.ts";
import { writeOpsEvent } from "../ops/events.ts";
import { scanLoginTokenHash } from "./scan-login-shared.ts";

const EXPIRES_IN_SECONDS = 15 * 60;

async function lockActiveScanAccount(sql: Sql, user: string): Promise<boolean> {
  // Ban and removal take the same user lock before revoking sessions, grants, and tokens.
  const { rowCount } = await sql.query(`
    select 1 from users u join scan_accounts s on s.user_id = u.id
    where u.id = $1 and u.banned_at is null for update of u`, [user]);
  return rowCount === 1;
}

/** Issue and audit a token on the same transaction. Postgres stores only its keyed hash. */
export async function mintScanLoginToken(sql: Sql, secret: string, user: string, node: string | null = null) {
  if (!await lockActiveScanAccount(sql, user)) return null;
  const token = randomBytes(32).toString("base64url");
  const hash = await scanLoginTokenHash(secret, token);
  await sql.query(`
    insert into scan_login_tokens (token_hash, user_id, expires_at)
    values ($1, $2, clock_timestamp() + make_interval(secs => $3))`, [hash, user, EXPIRES_IN_SECONDS]);
  const hashPrefix = hash.slice(0, 12);
  await writeOpsEvent(sql, "scan_login_minted", user, { tokenHashPrefix: hashPrefix }, node);
  return { token, hashPrefix, expiresInSeconds: EXPIRES_IN_SECONDS };
}

/** Revoke one live unused token by its audit prefix. An ambiguous prefix never removes a token. */
export async function revokeScanLoginToken(sql: Sql, hashPrefix: string): Promise<string | null> {
  const { rows: [revoked] } = await sql.query<{ user_id: string }>(`
    delete from scan_login_tokens
    where token_hash = (
      select min(token_hash) from scan_login_tokens
      where left(token_hash, 12) = $1 and used_at is null and expires_at > clock_timestamp()
      having count(*) = 1
    ) and used_at is null and expires_at > clock_timestamp()
    returning user_id`, [hashPrefix]);
  return revoked?.user_id ?? null;
}

/**
 * Use the same transaction as session creation so a failed sign-in leaves the token available.
 *
 * A token stays redeemable until it expires, from the allowlisted IP only, instead of once. A scanner may spend its
 * first request on a client that does not keep the session cookie (observed: a fingerprint pass followed by the real
 * crawl), and a single-use token then strands it with 403s for the rest of the TTL. `used_at` records the *first*
 * redemption for the audit trail.
 */
export async function redeemScanLoginToken(sql: Sql, user: string, hash: string): Promise<string | null> {
  if (!await lockActiveScanAccount(sql, user)) return null;
  // Check the expiry after the lock is acquired, even if a competing redemption rolled back.
  const { rows } = await sql.query<{ token_hash: string }>(`
    with locked as (
      select token_hash, expires_at from scan_login_tokens
      where token_hash = $1 and user_id = $2 for update
    )
    update scan_login_tokens set used_at = coalesce(scan_login_tokens.used_at, clock_timestamp()) from locked
    where scan_login_tokens.token_hash = locked.token_hash and locked.expires_at > clock_timestamp()
    returning scan_login_tokens.token_hash`, [hash, user]);
  return rows[0]?.token_hash.slice(0, 12) ?? null;
}
