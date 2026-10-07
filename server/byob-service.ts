import { z } from "zod";
import { ByobProfileInput, ByobProfileResult } from "./byob-profile.ts";
import {
  BotIdentitySchema,
  type BotIdentity,
  type IdentityLease,
  type IdentityScope,
} from "./bot-identity.ts";
import { ByobIdentityStore } from "./byob-store.ts";
import { ByobCredentialVault, PrivateBotToken } from "./byob-vault.ts";
import {
  byobInstallUrl,
  type ByobProvider,
  type VerifiedApplication,
} from "./byob-provider.ts";
export type ByobContext = { ownerId: string; projectId: string };
export type IdentityRuntimeIdentity = IdentityLease &
  Pick<BotIdentity, "kind" | "botUserId">;
export interface IdentityRuntime {
  // A synchronous cache fence complements the durable store guard. All trusted
  // external effects must check isCurrent immediately before sending.
  fence(identityId: string, credentialGeneration: number): void;
  stop(identityId: string, credentialGeneration: number): Promise<void>;
  start(
    identity: IdentityRuntimeIdentity,
    credential: <T>(consume: (token: string) => Promise<T>) => Promise<T>,
  ): Promise<void>;
  ready(identityId: string, credentialGeneration: number): boolean;
}
const uuid = z.string().uuid();
const scope = (identity: BotIdentity): IdentityScope => {
  if (identity.kind !== "byob" || !identity.ownerId)
    throw Error("Private identity owner required");
  return {
    ownerId: identity.ownerId,
    identityId: identity.identityId,
    applicationId: identity.applicationId,
    credentialGeneration: identity.credentialGeneration,
  };
};
export class ByobIdentityService {
  constructor(
    readonly store: ByobIdentityStore,
    private vault: ByobCredentialVault,
    private provider: ByobProvider,
    private runtime: IdentityRuntime,
    private guards: {
      assertProject(ownerId: string, projectId: string): void;
      authorizeInstallation(
        context: ByobContext,
        guildId: string,
        channelId: string,
      ): Promise<void>;
      applicationAvailable(applicationId: string): boolean;
    },
  ) {}
  private assert(context: ByobContext) {
    uuid.parse(context.projectId);
    this.guards.assertProject(context.ownerId, context.projectId);
  }
  getAuthorizedIdentity(context: ByobContext, id: string) {
    this.assert(context);
    uuid.parse(id);
    const identity = this.store.get(context.ownerId, id);
    if (
      identity.status !== "ready" ||
      !identity.secretRef ||
      !this.store.isCurrent(scope(identity), identity.secretRef)
    )
      throw Error("Identity is disconnected or changing");
    return identity;
  }
  isCurrent(context: ByobContext, lease: IdentityLease) {
    try {
      this.assert(context);
      const identity = this.store.get(context.ownerId, lease.identityId);
      return (
        identity.applicationId === lease.applicationId &&
        identity.credentialGeneration === lease.credentialGeneration &&
        this.store.isCurrent(scope(identity))
      );
    } catch {
      return false;
    }
  }
  async withCredential<T>(
    context: ByobContext,
    id: string,
    consume: (token: string) => Promise<T>,
  ) {
    const identity = this.getAuthorizedIdentity(context, id);
    return this.vault.withToken(
      identity.secretRef!,
      scope(identity),
      () => this.isCurrent(context, identity),
      consume,
    );
  }
  async ensureRuntime(context: ByobContext, id: string) {
    const identity = this.getAuthorizedIdentity(context, id);
    if (!this.runtime.ready(id, identity.credentialGeneration))
      await this.runtime.start(
        {
          identityId: id,
          applicationId: identity.applicationId,
          botUserId: identity.botUserId,
          kind: identity.kind,
          credentialGeneration: identity.credentialGeneration,
        },
        (consume) =>
          this.vault.withToken(
            identity.secretRef!,
            scope(identity),
            () => this.isCurrent(context, identity),
            consume,
          ),
      );
    return (
      this.isCurrent(context, identity) &&
      this.runtime.ready(id, identity.credentialGeneration)
    );
  }
  list(context: ByobContext) {
    this.assert(context);
    return this.store.list(context.ownerId);
  }
  async profile(
    context: ByobContext,
    id: string,
    raw: ByobProfileInput,
  ): Promise<ByobProfileResult> {
    const input = ByobProfileInput.parse(raw);
    const identity = this.getAuthorizedIdentity(context, id);
    if (
      identity.kind !== "byob" ||
      identity.ownerId !== context.ownerId ||
      !this.guards.applicationAvailable(identity.applicationId)
    )
      throw Error("Private profile access denied");
    if (input.credentialGeneration !== identity.credentialGeneration)
      return { status: "changed" };
    if (!this.provider.profile) return { status: "unsupported" };
    const current = () => this.isCurrent(context, identity);
    let result: ByobProfileResult;
    try {
      result = ByobProfileResult.parse(
        await this.withCredential(context, id, (token) =>
          this.provider.profile!(
            token,
            Object.freeze({ ...identity }),
            input,
            current,
          ),
        ),
      );
    } catch {
      return { status: current() ? "uncertain" : "changed" };
    }
    if (!current()) return { status: "changed" };
    if (result.status === "revoked")
      await this.reportCredentialRevocation(context.ownerId, identity);
    if (result.status === "updated")
      this.store.refreshBrand(identity, result.brand);
    return result;
  }
  private async verify(token: string, applicationId: string, ownerId: string) {
    try {
      return await this.provider.verify(token, applicationId, ownerId);
    } catch {
      throw Error(
        "Discord application, token and account ownership could not be verified",
      );
    }
  }
  private async stop(identity: BotIdentity) {
    try {
      this.runtime.fence(identity.identityId, identity.credentialGeneration);
      await this.runtime.stop(
        identity.identityId,
        identity.credentialGeneration,
      );
      this.store.stopped(identity.identityId, identity.credentialGeneration);
      return true;
    } catch {
      return false;
    }
  }
  private async finish(
    context: ByobContext,
    candidate: BotIdentity,
    verified: VerifiedApplication,
    token: string,
  ) {
    let ref: string | undefined;
    try {
      this.assert(context);
      if (!this.guards.applicationAvailable(candidate.applicationId))
        throw Error("Application is reserved");
      ref = await this.vault.stage(scope(candidate), token);
      this.assert(context);
      // Same synchronous turn; staged refs cannot be read. If identity CAS fails,
      // vault is immediately revoked and retained for retryable cleanup.
      this.vault.activate(ref, scope(candidate));
      const ready = this.store.activate(candidate, ref, verified.brand);
      try {
        await this.ensureRuntime(context, ready.identityId);
      } catch {
        /* Verified credential retained; readiness truthfully reports Gateway pending. */
      }
      if (!this.isCurrent(context, ready)) throw Error("Identity changed");
      return this.store.public(context.ownerId, ready.identityId);
    } catch {
      if (ref) this.vault.revoke(ref, scope(candidate));
      // Never overwrite a newer rotation/disconnect/delete. Reconcile discovers
      // stale active records after crashes using the durable identity guard.
      try {
        const current = this.store.get(context.ownerId, candidate.identityId);
        if (current.credentialGeneration === candidate.credentialGeneration) {
          const { next } = this.store.fence(
            context.ownerId,
            candidate.identityId,
            "revoked",
          );
          await this.stop(next);
        }
      } catch {}
      throw Error(
        "Identity connection failed or changed; retry with a valid private token",
      );
    } finally {
      await this.cleanup();
    }
  }
  async connect(
    context: ByobContext,
    input: { applicationId: string; token: string; consent: boolean },
  ) {
    this.assert(context);
    if (input.consent !== true)
      throw Error("Explicit private credential consent required");
    PrivateBotToken.parse(input.token);
    const verified = await this.verify(
      input.token,
      input.applicationId,
      context.ownerId,
    );
    this.assert(context);
    if (!this.guards.applicationAvailable(verified.applicationId))
      throw Error("Application unavailable");
    const identity = this.store.reserve(
      context.ownerId,
      verified.applicationId,
      verified.botUserId,
      verified.brand,
    );
    return this.finish(context, identity, verified, input.token);
  }
  async rotate(
    context: ByobContext,
    id: string,
    input: { token: string; consent: boolean },
  ) {
    this.assert(context);
    uuid.parse(id);
    if (input.consent !== true)
      throw Error("Explicit private credential consent required");
    PrivateBotToken.parse(input.token);
    const { old, next } = this.store.fence(context.ownerId, id, "pending");
    if (old.secretRef) this.vault.revoke(old.secretRef, scope(old));
    if (!(await this.stop(next)))
      throw Error("Identity is fenced; transport shutdown is pending");
    try {
      const verified = await this.verify(
        input.token,
        next.applicationId,
        context.ownerId,
      );
      if (verified.botUserId !== next.botUserId) throw Error();
      return await this.finish(context, next, verified, input.token);
    } catch {
      await this.cleanup();
      throw Error(
        "Credential replacement could not be verified; identity remains fenced",
      );
    }
  }
  async disconnect(context: ByobContext, id: string, deleted = false) {
    this.assert(context);
    uuid.parse(id);
    const { old, next } = this.store.fence(
      context.ownerId,
      id,
      "revoked",
      deleted,
    );
    if (old.secretRef) this.vault.revoke(old.secretRef, scope(old));
    const stopped = await this.stop(next),
      cleanup = await this.cleanup();
    return {
      identityId: id,
      status: "revoked" as const,
      credentialGeneration: next.credentialGeneration,
      deleted,
      transportStopPending: !stopped,
      ...cleanup,
    };
  }
  // Trusted deletion hook may run after the project tombstone is written. It
  // must not accept a browser-supplied owner or revoke shared/other identities.
  async revokeOwnedIdentity(ownerId: string, id: string) {
    uuid.parse(id);
    const { old, next } = this.store.fence(ownerId, id, "revoked", true);
    if (old.secretRef) this.vault.revoke(old.secretRef, scope(old));
    await this.stop(next);
    return this.cleanup();
  }
  // Trusted provider/Gateway invalid-token reports only. A stale report must
  // never revoke a newer token; ordinary network disconnects are not revocation.
  async reportCredentialRevocation(ownerId: string, lease: IdentityLease) {
    let next: BotIdentity;
    try {
      const current = this.store.get(ownerId, lease.identityId);
      if (
        current.applicationId !== lease.applicationId ||
        current.status !== "ready"
      )
        return { revoked: false };
      const fenced = this.store.fence(
        ownerId,
        lease.identityId,
        "revoked",
        false,
        lease.credentialGeneration,
      );
      next = fenced.next;
      if (fenced.old.secretRef)
        this.vault.revoke(fenced.old.secretRef, scope(fenced.old));
    } catch {
      return { revoked: false };
    }
    const stopped = await this.stop(next);
    return {
      revoked: true,
      transportStopPending: !stopped,
      ...(await this.cleanup()),
    };
  }
  async readiness(
    context: ByobContext,
    id: string,
    guildId: string,
    channelId: string,
  ) {
    const identity = this.getAuthorizedIdentity(context, id);
    await this.guards.authorizeInstallation(context, guildId, channelId);
    this.assert(context);
    const result = await this.withCredential(context, id, (token) =>
      this.provider.installation(
        token,
        identity.applicationId,
        identity.botUserId,
        context.ownerId,
        guildId,
        channelId,
      ),
    );
    if (!this.isCurrent(context, identity)) throw Error("Identity changed");
    if (result.status === "revoked") {
      await this.disconnect(context, id);
      return { ...result, gatewayReady: false };
    }
    if (result.status === "ready")
      try {
        await this.ensureRuntime(context, id);
      } catch {}
    if (!this.isCurrent(context, identity)) throw Error("Identity changed");
    if (result.brand) this.store.refreshBrand(identity, result.brand);
    return {
      ...result,
      gatewayReady: this.runtime.ready(id, identity.credentialGeneration),
      installUrl:
        result.installable === true
          ? byobInstallUrl(identity.applicationId, guildId)
          : undefined,
    };
  }
  private cleanup() {
    return this.vault.reconcile((s, ref) => this.store.isCurrent(s, ref));
  }
  // Call on startup and retry cleanup. Reconciliation never reactivates an
  // identity; uncertain shutdown/cleanup remains fenced and visible.
  async reconcile() {
    for (const identity of this.store.pendingStops()) await this.stop(identity);
    return this.cleanup();
  }
}
