import { createHash, randomUUID } from "node:crypto";
import type { Store } from "./store.ts";
import {
  ChatGptAuthError,
  consentScopes,
  type ChatGptScope,
  type VerifiedIdentity,
} from "./chatgpt-oauth.ts";

export type OwnerSession = {
  owner: string;
  sessionId: string;
  expires: number;
};
export type OwnerLink = {
  id: string;
  principal: string;
  owner: string;
  scopes: string;
  active: number;
  issued_after: number;
  expires: number;
  revision: number;
};
export const principalKey = (identity: VerifiedIdentity) =>
  createHash("sha256")
    .update(JSON.stringify([identity.issuer, identity.subject]))
    .digest("hex");
const fail = (message: string, statusCode: number) =>
  Object.assign(Error(message), { statusCode });
export class ChatGptLinks {
  constructor(public store: Store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS chatgpt_owner_links(
      id TEXT PRIMARY KEY, principal TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
      scopes TEXT NOT NULL, active INTEGER NOT NULL, issued_after INTEGER NOT NULL,
      expires INTEGER NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chatgpt_link_flows(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, session TEXT NOT NULL, json TEXT NOT NULL, expires INTEGER NOT NULL);`);
  }
  assertSession(signed: OwnerSession, now = Date.now()) {
    const session = this.store.db
      .prepare("SELECT owner,expires FROM sessions WHERE id=?")
      .get(signed.sessionId) as { owner: string; expires: number } | undefined;
    if (!session || session.owner !== signed.owner || session.expires <= now)
      throw fail("Sign in to link this account", 401);
  }
  consent(
    signed: OwnerSession,
    identity: VerifiedIdentity,
    scopes: ChatGptScope[],
    now = Date.now(),
  ) {
    consentScopes.parse(scopes);
    const principal = principalKey(identity),
      db = this.store.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      this.assertSession(signed, now);
      const existing = db
        .prepare("SELECT * FROM chatgpt_owner_links WHERE principal=?")
        .get(principal) as OwnerLink | undefined;
      if (existing && existing.owner !== signed.owner)
        throw fail(
          "This provider identity is already linked to another Camel account",
          409,
        );
      const count = db
        .prepare(
          "SELECT count(*) n FROM chatgpt_owner_links WHERE owner=? AND active=1 AND expires>?",
        )
        .get(signed.owner, now) as { n: number };
      const total = db
        .prepare("SELECT count(*) n FROM chatgpt_owner_links")
        .get() as { n: number };
      if (
        (!existing && total.n >= 10000) ||
        ((!existing || !existing.active || existing.expires <= now) &&
          count.n >= 5)
      )
        throw fail(
          "Account-link capacity reached; disconnect an existing connection",
          429,
        );
      const link: OwnerLink = {
        id: existing?.id ?? randomUUID(),
        principal,
        owner: signed.owner,
        scopes: JSON.stringify(scopes),
        active: 1,
        // Require fresh authorization after consent; old tokens never resurrect on reconnect.
        issued_after: Math.floor(now / 1000) + 1,
        expires: now + 30 * 86400000,
        revision: (existing?.revision ?? 0) + 1,
      };
      db.prepare(
        `INSERT INTO chatgpt_owner_links VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(principal) DO UPDATE SET scopes=excluded.scopes,active=1,
        issued_after=excluded.issued_after,expires=excluded.expires,revision=excluded.revision`,
      ).run(
        link.id,
        link.principal,
        link.owner,
        link.scopes,
        link.active,
        link.issued_after,
        link.expires,
        link.revision,
      );
      db.exec("COMMIT");
      return link;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  resolve(identity: VerifiedIdentity, issuedAt: number, now = Date.now()) {
    const link = this.store.db
      .prepare("SELECT * FROM chatgpt_owner_links WHERE principal=?")
      .get(principalKey(identity)) as OwnerLink | undefined;
    if (
      !link ||
      !link.active ||
      link.expires <= now ||
      issuedAt < link.issued_after
    )
      throw new ChatGptAuthError(401, "invalid_token");
    return link;
  }
  check(
    link: OwnerLink,
    issuedAt: number,
    tokenExpiry: number,
    now = Date.now(),
  ) {
    const current = this.store.db
      .prepare("SELECT * FROM chatgpt_owner_links WHERE id=?")
      .get(link.id) as OwnerLink | undefined;
    if (
      !current ||
      !current.active ||
      current.owner !== link.owner ||
      current.revision !== link.revision ||
      current.expires <= now ||
      tokenExpiry <= now ||
      issuedAt < current.issued_after
    )
      throw new ChatGptAuthError(401, "invalid_token");
  }
  list(owner: string) {
    return this.store.db
      .prepare(
        "SELECT id,scopes,active,expires FROM chatgpt_owner_links WHERE owner=?",
      )
      .all(owner)
      .map((row) => ({
        id: String(row.id),
        scopes: JSON.parse(String(row.scopes)) as ChatGptScope[],
        active: row.active === 1 && Number(row.expires) > Date.now(),
        expiresAt: row.expires,
      }));
  }
  revoke(owner: string, id: string) {
    this.store.db
      .prepare(
        "UPDATE chatgpt_owner_links SET active=0,revision=revision+1 WHERE id=? AND owner=?",
      )
      .run(id, owner);
    this.store.db
      .prepare("DELETE FROM chatgpt_link_flows WHERE owner=?")
      .run(owner);
  }
  // Integration hook for account compromise/deletion; never accepts a model owner selector.
  revokeOwner(owner: string) {
    this.store.db
      .prepare(
        "UPDATE chatgpt_owner_links SET active=0,revision=revision+1 WHERE owner=?",
      )
      .run(owner);
    this.store.db
      .prepare("DELETE FROM chatgpt_link_flows WHERE owner=?")
      .run(owner);
  }
}
