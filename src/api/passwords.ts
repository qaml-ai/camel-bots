import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import type { Db } from "../db.ts";

/**
 * Email and password sign-in, for accounts an operator makes (scripts/reviewer-account.ts): the people who review the
 * app connector have no Discord account of ours. There is no sign-up and no reset by email; only the operator's script
 * sets a password. Hashes are scrypt (N 2^15, r 8, p 1) with a random salt: `scrypt$<N>$<r>$<p>$<salt>$<hash>`.
 * After MAX_FAILURES wrong passwords in a row an account takes none for LOCK_MINUTES.
 */
export const MIN_PASSWORD = 16;
const MAX_FAILURES = 10;
const LOCK_MINUTES = 15;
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

/** Whose password this is: the user's id, or why not (one message for an unknown email and a wrong password). */
export async function checkPassword(db: Db, email: unknown, password: unknown): Promise<{ user: string } | { error: string }> {
  const address = normalizeEmail(email);
  const wrong = { error: "That email and password don't match an account." };
  if (!address || typeof password !== "string" || !password || password.length > 1024) return wrong;
  const { rows: [row] } = await db.query(
    "select user_id, hash, failures >= $2 and failed_at > now() - make_interval(mins => $3) as locked from user_passwords where email = $1", [address, MAX_FAILURES, LOCK_MINUTES]);
  if (!row) {
    await verifyPassword(password, await (decoy ??= hashPassword(randomBytes(24).toString("base64url"))));
    return wrong;
  }
  if (row.locked) return { error: `Too many wrong passwords. Try again in ${LOCK_MINUTES} minutes.` };
  if (!(await verifyPassword(password, row.hash))) {
    await db.query("update user_passwords set failures = case when failed_at > now() - make_interval(mins => $2) then failures + 1 else 1 end, failed_at = now() where user_id = $1", [row.user_id, LOCK_MINUTES]);
    return wrong;
  }
  await db.query("update user_passwords set failures = 0, failed_at = null where user_id = $1", [row.user_id]);
  return { user: row.user_id };
}
