import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  BotIdentitySchema,
  publicBotIdentity,
  type BotIdentity,
  type IdentityBrand,
  type IdentityScope,
} from "./bot-identity.ts";
type Row = { json: string; brand: string; deleted: number; needs_stop: number };
export class ByobIdentityStore {
  constructor(readonly db: DatabaseSync) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS byob_identities(id TEXT PRIMARY KEY,owner TEXT NOT NULL,application TEXT UNIQUE NOT NULL,json TEXT NOT NULL,brand TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0,needs_stop INTEGER NOT NULL DEFAULT 0)",
    );
  }
  private row(ownerId: string | null, id: string, includeDeleted = false) {
    if (!ownerId) throw Error("Identity unavailable");
    const row = this.db
      .prepare(
        "SELECT json,brand,deleted,needs_stop FROM byob_identities WHERE id=? AND owner=?",
      )
      .get(id, ownerId) as Row | undefined;
    if (!row || (row.deleted && !includeDeleted))
      throw Error("Identity unavailable");
    return row;
  }
  get(ownerId: string, id: string) {
    return BotIdentitySchema.parse(JSON.parse(this.row(ownerId, id).json));
  }
  public(ownerId: string, id: string) {
    const row = this.row(ownerId, id);
    return publicBotIdentity(
      BotIdentitySchema.parse(JSON.parse(row.json)),
      JSON.parse(row.brand),
    );
  }
  list(ownerId: string) {
    const rows = this.db
      .prepare(
        "SELECT json,brand FROM byob_identities WHERE owner=? AND deleted=0 ORDER BY id",
      )
      .all(ownerId) as Row[];
    return rows.map((r) =>
      publicBotIdentity(
        BotIdentitySchema.parse(JSON.parse(r.json)),
        JSON.parse(r.brand),
      ),
    );
  }
  reserve(
    ownerId: string,
    applicationId: string,
    botUserId: string,
    brand: IdentityBrand,
  ) {
    if (
      this.list(ownerId).length >= 10 ||
      Number(
        (
          this.db.prepare("SELECT count(*) n FROM byob_identities").get() as {
            n: number;
          }
        ).n,
      ) >= 1000
    )
      throw Error("Identity capacity reached");
    const identity = BotIdentitySchema.parse({
      identityId: randomUUID(),
      ownerId,
      kind: "byob",
      applicationId,
      botUserId,
      status: "pending",
      credentialGeneration: 1,
    });
    try {
      this.db
        .prepare(
          "INSERT INTO byob_identities(id,owner,application,json,brand) VALUES(?,?,?,?,?)",
        )
        .run(
          identity.identityId,
          ownerId,
          applicationId,
          JSON.stringify(identity),
          JSON.stringify(brand),
        );
    } catch {
      throw Error("Application already connected or unavailable");
    }
    return identity;
  }
  private write(identity: BotIdentity) {
    this.db
      .prepare("UPDATE byob_identities SET json=? WHERE id=? AND owner=?")
      .run(
        JSON.stringify(BotIdentitySchema.parse(identity)),
        identity.identityId,
        identity.ownerId,
      );
  }
  // Synchronous transaction boundary: all old leases become invalid before I/O.
  fence(
    ownerId: string,
    id: string,
    status: "pending" | "revoked",
    deleted = false,
    expectedGeneration?: number,
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.row(ownerId, id, true),
        old = BotIdentitySchema.parse(JSON.parse(row.json));
      if (row.deleted && !deleted) throw Error("Identity unavailable");
      if (
        expectedGeneration !== undefined &&
        old.credentialGeneration !== expectedGeneration
      )
        throw Error("Identity generation changed");
      const next = {
        ...old,
        status,
        credentialGeneration: old.credentialGeneration + 1,
      };
      delete next.secretRef;
      this.write(next);
      this.db
        .prepare("UPDATE byob_identities SET deleted=?,needs_stop=1 WHERE id=?")
        .run(deleted || Boolean(row.deleted) ? 1 : 0, id);
      this.db.exec("COMMIT");
      return { old, next };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  stopped(id: string, generation: number) {
    const row = this.db
      .prepare("SELECT json FROM byob_identities WHERE id=?")
      .get(id) as Row | undefined;
    if (row && JSON.parse(row.json).credentialGeneration === generation)
      this.db
        .prepare(
          "UPDATE byob_identities SET needs_stop=0 WHERE id=? AND json_extract(json,'$.credentialGeneration')=?",
        )
        .run(id, generation);
  }
  activate(candidate: BotIdentity, secretRef: string, brand: IdentityBrand) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.row(candidate.ownerId, candidate.identityId),
        current = BotIdentitySchema.parse(JSON.parse(row.json));
      if (
        row.needs_stop ||
        current.status !== "pending" ||
        current.credentialGeneration !== candidate.credentialGeneration ||
        current.applicationId !== candidate.applicationId ||
        current.botUserId !== candidate.botUserId
      )
        throw Error("Identity changed; reconnect");
      const ready: BotIdentity = { ...current, status: "ready", secretRef };
      this.write(ready);
      this.db
        .prepare("UPDATE byob_identities SET brand=? WHERE id=?")
        .run(JSON.stringify(brand), ready.identityId);
      this.db.exec("COMMIT");
      return ready;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  isCurrent(scope: IdentityScope, ref?: string) {
    try {
      const row = this.row(scope.ownerId, scope.identityId),
        id = BotIdentitySchema.parse(JSON.parse(row.json));
      return (
        !row.needs_stop &&
        id.status === "ready" &&
        id.credentialGeneration === scope.credentialGeneration &&
        id.applicationId === scope.applicationId &&
        !!id.secretRef &&
        (!ref || id.secretRef === ref)
      );
    } catch {
      return false;
    }
  }
  refreshBrand(identity: BotIdentity, brand: IdentityBrand) {
    this.db
      .prepare(
        "UPDATE byob_identities SET brand=? WHERE id=? AND owner=? AND deleted=0 AND json_extract(json,'$.credentialGeneration')=? AND json_extract(json,'$.status')='ready'",
      )
      .run(
        JSON.stringify(brand),
        identity.identityId,
        identity.ownerId,
        identity.credentialGeneration,
      );
  }
  pendingStops() {
    return (
      this.db
        .prepare("SELECT json FROM byob_identities WHERE needs_stop=1")
        .all() as Row[]
    ).map((r) => BotIdentitySchema.parse(JSON.parse(r.json)));
  }
}
