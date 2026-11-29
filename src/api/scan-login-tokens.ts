import { randomBytes } from "node:crypto";
import type { Db, Sql } from "../db.ts";
import { scanLoginTokenHash } from "../shared/scan-login.ts";

const EXPIRES_IN_SECONDS = 15 * 60;

/** Return the bearer token to the operator. Postgres stores only its keyed hash. */
export async function mintScanLoginToken(db: Pick<Db, "query">, secret: string, user: string) {
  const token = randomBytes(32).toString("base64url");
  const hash = await scanLoginTokenHash(secret, token);
  const { rowCount } = await db.query(`
    insert into scan_login_tokens (token_hash, user_id, expires_at)
    select $1, id, clock_timestamp() + make_interval(secs => $3) from users where id = $2`, [hash, user, EXPIRES_IN_SECONDS]);
  if (!rowCount) throw new Error("SCAN_LOGIN_USER must identify an existing account");
  return { token, hashPrefix: hash.slice(0, 12), expiresInSeconds: EXPIRES_IN_SECONDS };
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

/** Use the same transaction as session creation so a failed sign-in leaves the token available. */
export async function redeemScanLoginToken(sql: Sql, user: string, hash: string): Promise<string | null> {
  // Check the expiry after the lock is acquired, even if a competing redemption rolled back.
  const { rows } = await sql.query<{ token_hash: string }>(`
    with locked as (
      select token_hash, expires_at from scan_login_tokens
      where token_hash = $1 and user_id = $2 and used_at is null for update
    )
    update scan_login_tokens set used_at = clock_timestamp() from locked
    where scan_login_tokens.token_hash = locked.token_hash and locked.expires_at > clock_timestamp()
    returning scan_login_tokens.token_hash`, [hash, user]);
  return rows[0]?.token_hash.slice(0, 12) ?? null;
}
