/**
 * Bring-your-own Discord apps' bot tokens, encrypted at rest. A sealed token is bound to its application id (KMS
 * encryption context, or AES-GCM associated data), so a sealed value copied onto another app's row doesn't open.
 *
 * - `LocalTokenVault`: AES-256-GCM under a 32-byte key from the environment (`TOKEN_ENCRYPTION_KEY`). This is what
 *   seals tokens now; the Workers deploy uses the same format (WorkerAesTokenVault in cloudflare-worker/).
 * - `KmsTokenVault`: AWS KMS Encrypt/Decrypt with a dedicated key. LEGACY READ PATH: the ECS deploy sealed tokens with
 *   KMS (`kms:` values) until AWS was retired in December 2026. The Worker cannot open `kms:` values, and whether any
 *   remain in the database is not yet verified, so this vault, `CompositeTokenVault`'s `kms:` fallback and
 *   @aws-sdk/client-kms stay until scripts/reencrypt-vault-kms-to-aes.ts has re-sealed them all and none are left.
 *
 * Sealed values carry their kind (`kms:` or `aes:`), so a vault refuses one it can't open instead of misreading it.
 * Tokens are never logged: errors name the application, not the value.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";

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
const KMS_PREFIX = "kms:";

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

/** Legacy read path for `kms:` values (see the top of this file). */
export class KmsTokenVault implements TokenVault {
  readonly #kms: Pick<KMSClient, "send">;
  readonly #keyId: string;

  constructor(options: { keyId: string; client?: Pick<KMSClient, "send"> }) {
    this.#keyId = options.keyId;
    this.#kms = options.client ?? new KMSClient({});
  }

  async seal(applicationId: string, token: string): Promise<string> {
    const { CiphertextBlob } = await this.#kms.send(
      new EncryptCommand({ KeyId: this.#keyId, Plaintext: Buffer.from(token, "utf8"), EncryptionContext: { purpose: "camel-bots app token", application: applicationId } }),
    );
    if (!CiphertextBlob) throw new VaultError("KMS returned no ciphertext");
    return KMS_PREFIX + Buffer.from(CiphertextBlob).toString("base64");
  }

  async open(applicationId: string, sealed: string): Promise<string> {
    if (!sealed.startsWith(KMS_PREFIX)) throw new VaultError(`application ${applicationId}'s token was sealed by another kind of vault`);
    const { Plaintext } = await this.#kms.send(
      new DecryptCommand({
        KeyId: this.#keyId,
        CiphertextBlob: Buffer.from(sealed.slice(KMS_PREFIX.length), "base64"),
        EncryptionContext: { purpose: "camel-bots app token", application: applicationId },
      }),
    );
    if (!Plaintext) throw new VaultError("KMS returned no plaintext");
    return Buffer.from(Plaintext).toString("utf8");
  }
}

/**
 * Dual-read migration vault: seals all new ciphertexts with `primary` (AES-256-GCM `aes:`), while still opening both
 * `aes:` (via `primary`) and legacy `kms:` (via `fallback`) during a live zero-downtime migration off AWS KMS.
 */
export class CompositeTokenVault implements TokenVault {
  readonly #primary: LocalTokenVault;
  readonly #fallback: KmsTokenVault;

  constructor(primary: LocalTokenVault, fallback: KmsTokenVault) {
    this.#primary = primary;
    this.#fallback = fallback;
  }

  seal(applicationId: string, token: string): Promise<string> {
    return this.#primary.seal(applicationId, token);
  }

  open(applicationId: string, sealed: string): Promise<string> {
    if (sealed.startsWith(AES_PREFIX)) return this.#primary.open(applicationId, sealed);
    if (sealed.startsWith(KMS_PREFIX)) return this.#fallback.open(applicationId, sealed);
    return Promise.reject(new VaultError(`application ${applicationId}'s token was sealed by another kind of vault`));
  }
}

/**
 * The vault the environment configures:
 * - Both `TOKEN_ENCRYPTION_KEY` and `TOKEN_KMS_KEY_ID`: `CompositeTokenVault` (seals AES, opens both AES and KMS)
 * - Only `TOKEN_KMS_KEY_ID`: `KmsTokenVault`
 * - Only `TOKEN_ENCRYPTION_KEY`: `LocalTokenVault` (pure AES-256-GCM, zero AWS dependency)
 * - Neither: none (BYO apps are off).
 */
export function vaultFromEnv(env: Record<string, string | undefined>): TokenVault | undefined {
  if (env.TOKEN_ENCRYPTION_KEY && env.TOKEN_KMS_KEY_ID) {
    return new CompositeTokenVault(new LocalTokenVault(env.TOKEN_ENCRYPTION_KEY), new KmsTokenVault({ keyId: env.TOKEN_KMS_KEY_ID }));
  }
  if (env.TOKEN_KMS_KEY_ID) return new KmsTokenVault({ keyId: env.TOKEN_KMS_KEY_ID });
  if (env.TOKEN_ENCRYPTION_KEY) return new LocalTokenVault(env.TOKEN_ENCRYPTION_KEY);
  return undefined;
}
