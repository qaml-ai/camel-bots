import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import type { Db } from "../db.ts";

/**
 * Email and password sign-in, for accounts an operator makes (scripts/reviewer-account.ts): the people who review the
 * app connector have no Discord account of ours. There is no sign-up and no reset by email; only the operator's script
 * sets a password. Hashes are scrypt (N 2^15, r 8, p 1) with a random salt: `scrypt$<N>$<r>$<p>$<salt>$<hash>`.
 * Failed sign-ins are limited per client address, per address and email, and (a high backstop) per email: checkPassword.
 */
export const MIN_PASSWORD = 16;
const PARAMS = { N: 1 << 15, r: 8, p: 1 };

const derive = (password: string, salt: Buffer, params: ScryptOptions & { N: number }) => new Promise<Buffer>((resolve, reject) =>
  scrypt(password.normalize("NFKC"), salt, 32, { ...params, maxmem: 128 * params.N * (params.r ?? 8) * 2 }, (error, key) => error ? reject(error) : resolve(key)));

export async function hashPassword(password: string): Promise<string> {
  if (password.length < MIN_PASSWORD) throw new Error(`A password is at least ${MIN_PASSWORD} characters`);
  const salt = randomBytes(16);
  const key = await derive(password, salt, PARAMS);
  return ["scrypt", PARAMS.N, PARAMS.r, PARAMS.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const [scheme, n, r, p, salt, key] = hash.split("$");
  if (scheme !== "scrypt" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64url");
  const given = await derive(password, Buffer.from(salt, "base64url"), { N: Number(n), r: Number(r), p: Number(p) });
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** An email address as accounts are keyed: trimmed and lowercased; null when it isn't one. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{1,63}$/.test(email) ? email : null;
}

/** A hash every unknown email is checked against, so a wrong email takes as long as a wrong password. */
let decoy: Promise<string> | undefined;

/**
 * How many failed sign-ins each scope takes in its window before refusing more: per client address, per address and
 * email, and per email whatever the address (a backstop high enough that no one address can lock an account out).
 */
export const PASSWORD_LIMITS = Object.freeze({
  ip: { failures: 30, minutes: 15 },
  ip_email: { failures: 10, minutes: 15 },
  email: { failures: 100, minutes: 60 },
});
/** scrypt checks running at once in this process at most, and waiting at most: past both, a sign-in is refused. */
export const PASSWORD_CONCURRENCY = Object.freeze({ running: 4, waiting: 16 });
const LIMITED = "Too many sign-in attempts. Try again in a few minutes.";
const BUSY = "Sign-in is busy right now. Try again in a moment.";

let running = 0;
const waiting: Array<() => void> = [];
/** `work` once a slot is free, or null when PASSWORD_CONCURRENCY is used up (it burns CPU and memory each time). */
async function limited<T>(work: () => Promise<T>): Promise<T | null> {
  if (running >= PASSWORD_CONCURRENCY.running) {
    if (waiting.length >= PASSWORD_CONCURRENCY.waiting) return null;
    await new Promise<void>(resolve => waiting.push(resolve));
  } else running++;
  try { return await work(); }
  finally {
    const next = waiting.shift();
    if (next) next(); else running--;
  }
}

let prunedAt = 0;

function limiterUnavailable(reason: "read" | "record_failure" | "clear_success" | "prune"): void {
  // Abuse-control storage must not stop a valid sign-in. Never log the address, email or database error.
  try { console.warn(JSON.stringify({ type: "password_rate_limit_unavailable", reason })); } catch { /* logging must not stop sign-in */ }
}

/**
 * Whose password this is: the user's id, or why not. An unknown email and a wrong password get the same answer, after
 * the same work. `ip` is the client's address; past PASSWORD_LIMITS for it, it and the email, or the email alone,
 * every try is refused (`limited`) without checking the password. If that limiter's storage fails, credentials are
 * still checked under the concurrency cap; failures to read credentials still fail the sign-in.
 */
export async function checkPassword(db: Db, ip: string, email: unknown, password: unknown): Promise<{ user: string } | { error: string; limited?: boolean }> {
  const wrong = { error: "That email and password don't match an account." };
  const address = normalizeEmail(email);
  if (!address || typeof password !== "string" || !password || password.length > 1024) return wrong;
  const keys = { ip, ip_email: `${ip} ${address}`, email: address };
  let counts: { ip: boolean; ip_email: boolean; email: boolean } | undefined;
  try {
    ({ rows: [counts] } = await db.query<{ ip: boolean; ip_email: boolean; email: boolean }>(`
      select
        count(*) filter (where scope = 'ip' and key = $1 and at > now() - make_interval(mins => $4)) >= $5 as ip,
        count(*) filter (where scope = 'ip_email' and key = $2 and at > now() - make_interval(mins => $6)) >= $7 as ip_email,
        count(*) filter (where scope = 'email' and key = $3 and at > now() - make_interval(mins => $8)) >= $9 as email
      from password_failures where (scope, key) in (('ip', $1), ('ip_email', $2), ('email', $3))`,
    [keys.ip, keys.ip_email, keys.email, PASSWORD_LIMITS.ip.minutes, PASSWORD_LIMITS.ip.failures, PASSWORD_LIMITS.ip_email.minutes, PASSWORD_LIMITS.ip_email.failures, PASSWORD_LIMITS.email.minutes, PASSWORD_LIMITS.email.failures]));
  } catch { limiterUnavailable("read"); }
  if (counts && (counts.ip || counts.ip_email || counts.email)) {
    console.log(JSON.stringify({ type: "password_signin_limited", scope: counts.ip_email ? "ip_email" : counts.ip ? "ip" : "email" }));
    return { error: LIMITED, limited: true };
  }
  const { rows: [row] } = await db.query("select user_id, hash from user_passwords where email = $1", [address]);
  const ok = await limited(async () => verifyPassword(password, row?.hash ?? await (decoy ??= hashPassword(randomBytes(24).toString("base64url")))));
  if (ok === null) return { error: BUSY, limited: true };
  if (!row || !ok) {
    try { await db.query("insert into password_failures (scope, key) values ('ip', $1), ('ip_email', $2), ('email', $3)", [keys.ip, keys.ip_email, keys.email]); }
    catch { limiterUnavailable("record_failure"); }
    if (Date.now() - prunedAt > 600_000) {
      prunedAt = Date.now();
      void Promise.resolve().then(() => db.query("delete from password_failures where at < now() - interval '1 hour'"))
        .catch(() => limiterUnavailable("prune"));
    }
    return wrong;
  }
  try { await db.query("delete from password_failures where scope = 'ip_email' and key = $1", [keys.ip_email]); }
  catch { limiterUnavailable("clear_success"); }
  return { user: row.user_id };
}
