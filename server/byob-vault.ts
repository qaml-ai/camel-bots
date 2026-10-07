import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { IdentityScope } from "./bot-identity.ts";

export const PrivateBotToken = z
  .string()
  .min(20)
  .max(4096)
  .regex(/^[A-Za-z0-9._-]+$/);
const Ref = z.string().regex(/^byob:[a-f0-9-]{36}$/);
const scopeKey = (scope: IdentityScope) => {
  if (!scope.ownerId) throw Error("Private credential access denied");
  return JSON.stringify([
    scope.ownerId,
    scope.identityId,
    scope.applicationId,
    scope.credentialGeneration,
  ]);
};
// Only trusted adapters see plaintext. Production wiring must explicitly inject
// an approved private backend/key provider; this module creates no grants/keys.
export interface SecretBackend {
  put(ref: string, scope: IdentityScope, token: string): Promise<void>;
  read(ref: string, scope: IdentityScope): Promise<string>;
  remove(ref: string, scope: IdentityScope): Promise<void>;
}
export class EncryptedSqliteSecretBackend implements SecretBackend {
  private key: Buffer;
  constructor(
    private db: DatabaseSync,
    key: Uint8Array,
  ) {
    if (key.byteLength !== 32)
      throw Error("A private 256-bit vault key is required");
    this.key = Buffer.from(key);
    db.exec(
      "CREATE TABLE IF NOT EXISTS byob_secret_blobs(ref TEXT PRIMARY KEY,blob BLOB NOT NULL)",
    );
  }
  async put(ref: string, scope: IdentityScope, token: string) {
    Ref.parse(ref);
    PrivateBotToken.parse(token);
    const ledger = this.db
      .prepare("SELECT state FROM byob_secrets WHERE ref=?")
      .get(ref) as { state: string } | undefined;
    if (ledger?.state !== "staged") throw Error("Credential write fenced");
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(ref + scopeKey(scope)));
    const encrypted = Buffer.concat([
      cipher.update(token, "utf8"),
      cipher.final(),
    ]);
    if (
      !this.db
        .prepare(
          "INSERT INTO byob_secret_blobs SELECT ?,? WHERE EXISTS(SELECT 1 FROM byob_secrets WHERE ref=? AND scope=? AND state='staged') RETURNING ref",
        )
        .get(
          ref,
          Buffer.concat([iv, cipher.getAuthTag(), encrypted]),
          ref,
          scopeKey(scope),
        )
    )
      throw Error("Credential write fenced");
  }
  async read(ref: string, scope: IdentityScope) {
    try {
      Ref.parse(ref);
      const row = this.db
        .prepare("SELECT blob FROM byob_secret_blobs WHERE ref=?")
        .get(ref) as { blob: Uint8Array } | undefined;
      if (!row) throw Error();
      const blob = Buffer.from(row.blob),
        decipher = createDecipheriv(
          "aes-256-gcm",
          this.key,
          blob.subarray(0, 12),
        );
      decipher.setAAD(Buffer.from(ref + scopeKey(scope)));
      decipher.setAuthTag(blob.subarray(12, 28));
      return PrivateBotToken.parse(
        Buffer.concat([
          decipher.update(blob.subarray(28)),
          decipher.final(),
        ]).toString("utf8"),
      );
    } catch {
      throw Error("Private credential unavailable");
    }
  }
  async remove(ref: string, _scope: IdentityScope) {
    Ref.parse(ref);
    this.db.prepare("DELETE FROM byob_secret_blobs WHERE ref=?").run(ref);
  }
  close() {
    this.key.fill(0);
  }
}
type VaultRow = { ref: string; scope: string; state: string };
export class ByobCredentialVault {
  private staging = new Set<string>();
  constructor(
    private db: DatabaseSync,
    private backend: SecretBackend,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS byob_secrets(ref TEXT PRIMARY KEY,scope TEXT NOT NULL,state TEXT NOT NULL)",
    );
  }
  async stage(scope: IdentityScope, token: string) {
    PrivateBotToken.parse(token);
    const ref = "byob:" + randomUUID();
    // Record before remote write: a timeout/crash cannot create an untracked
    // secret. Staged credentials are never usable by a transport.
    this.db
      .prepare("INSERT INTO byob_secrets VALUES(?,?,'staged')")
      .run(ref, scopeKey(scope));
    this.staging.add(ref);
    try {
      await this.backend.put(ref, scope, token);
      return ref;
    } catch {
      this.revoke(ref, scope);
      throw Error("Private credential storage failed");
    }
  }
  private row(ref: string, scope: IdentityScope) {
    const row = this.db
      .prepare("SELECT ref,scope,state FROM byob_secrets WHERE ref=?")
      .get(Ref.parse(ref)) as VaultRow | undefined;
    if (!row || row.scope !== scopeKey(scope))
      throw Error("Private credential access denied");
    return row;
  }
  activate(ref: string, scope: IdentityScope) {
    if (this.row(ref, scope).state !== "staged")
      throw Error("Private credential activation denied");
    if (
      !this.db
        .prepare(
          "UPDATE byob_secrets SET state='active' WHERE ref=? AND state='staged' RETURNING ref",
        )
        .get(ref)
    )
      throw Error("Private credential activation denied");
    this.staging.delete(ref);
  }
  revoke(ref: string, scope: IdentityScope) {
    this.row(ref, scope);
    this.db
      .prepare("UPDATE byob_secrets SET state='cleanup' WHERE ref=?")
      .run(ref);
    this.staging.delete(ref);
  }
  async withToken<T>(
    ref: string,
    scope: IdentityScope,
    authorized: () => boolean,
    consume: (token: string) => Promise<T>,
  ): Promise<T> {
    try {
      if (this.row(ref, scope).state !== "active" || !authorized())
        throw Error();
      const token = await this.backend.read(ref, scope);
      // A disconnect/rotation may have happened during private backend I/O.
      if (this.row(ref, scope).state !== "active" || !authorized())
        throw Error();
      return await consume(token);
    } catch {
      throw Error("Private credential operation denied or unavailable");
    }
  }
  async reconcile(authorized: (scope: IdentityScope, ref: string) => boolean) {
    const rows = this.db
      .prepare("SELECT ref,scope,state FROM byob_secrets")
      .all() as VaultRow[];
    let pending = 0;
    for (const row of rows) {
      if (row.state === "cleaned" || this.staging.has(row.ref)) continue;
      const [ownerId, identityId, applicationId, credentialGeneration] =
        JSON.parse(row.scope);
      const scope: IdentityScope = {
        ownerId,
        identityId,
        applicationId,
        credentialGeneration,
      };
      if (row.state === "active" && authorized(scope, row.ref)) continue;
      this.revoke(row.ref, scope);
      try {
        await this.backend.remove(row.ref, scope);
        // Retain a non-secret tombstone. Adapter remove must fence all delayed
        // writes for this reference, including unknown-outcome remote writes.
        this.db
          .prepare(
            "UPDATE byob_secrets SET state='cleaned' WHERE ref=? AND state='cleanup'",
          )
          .run(row.ref);
      } catch {
        pending++;
      }
    }
    return { cleanupPending: pending };
  }
}
