/**
 * Bring-your-own Discord apps' bot tokens, encrypted at rest. A sealed token is bound to its application id
 * (AES-256-GCM associated data), so a sealed value copied onto another app's row doesn't open.
 *
 * `LocalTokenVault` uses AES-256-GCM under a 32-byte key from `TOKEN_ENCRYPTION_KEY`, matching the
 * Cloudflare Worker's `WorkerAesTokenVault` format (`aes:<iv>.<tag>.<data>`).
 *
 * Sealed values carry their kind (`aes:`), so the vault refuses unrecognized formats instead of misreading them.
 * Tokens are never logged: errors name the application, not the value.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface TokenVault {
  seal(applicationId: string, token: string): Promise<string>;
  open(applicationId: string, sealed: string): Promise<string>;
}

export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultError";
  }
}

const AES_PREFIX = "aes:";

export class LocalTokenVault implements TokenVault {
  readonly #key: Buffer;

  /** `key`: 32 bytes, or 64 hex characters, or base64 of 32 bytes. */
  constructor(key: Buffer | string) {
    const bytes = typeof key === "string" ? (/^[0-9a-fA-F]{64}$/.test(key) ? Buffer.from(key, "hex") : Buffer.from(key, "base64")) : key;
    if (bytes.length !== 32) throw new VaultError("the token key must be 32 bytes (64 hex characters, or base64)");
    this.#key = bytes;
  }

  async seal(applicationId: string, token: string): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(`camel-bots app token\0${applicationId}`));
    const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return AES_PREFIX + [iv, cipher.getAuthTag(), data].map((part) => part.toString("base64")).join(".");
  }

  async open(applicationId: string, sealed: string): Promise<string> {
    if (!sealed.startsWith(AES_PREFIX)) throw new VaultError(`application ${applicationId}'s token was sealed by another kind of vault`);
    const [iv, tag, data] = sealed.slice(AES_PREFIX.length).split(".").map((part) => Buffer.from(part, "base64"));
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.#key, iv!);
      decipher.setAAD(Buffer.from(`camel-bots app token\0${applicationId}`));
      decipher.setAuthTag(tag!);
      return Buffer.concat([decipher.update(data!), decipher.final()]).toString("utf8");
    } catch {
      throw new VaultError(`application ${applicationId}'s token does not open with this key`);
    }
  }
}

/** Returns an AES-256-GCM token vault when `TOKEN_ENCRYPTION_KEY` is set, or `undefined` (BYO apps off). */
export function vaultFromEnv(env: Record<string, string | undefined>): TokenVault | undefined {
  if (env.TOKEN_ENCRYPTION_KEY) return new LocalTokenVault(env.TOKEN_ENCRYPTION_KEY);
  return undefined;
}
