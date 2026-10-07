import { DiscordInstallations } from "./discord-installations.ts";
import type { OngoingInstallationPolicy } from "../server/discord-installation-policy.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { CommandSyncStatus } from "../server/domain.ts";
import { ByobProfileInput } from "../server/byob-profile.ts";
import { GatewayIntentBits, type Client } from "discord.js";
import { Broker } from "./broker.ts";
import { DiscordRouting } from "./discord-routing.ts";
import { DiscordActions } from "./discord-actions.ts";
import {
  attachCapabilityGateway,
  registerGuildCommands,
  type CapabilityGateway,
  type CapabilityGatewayDetach,
} from "./discord-gateway.ts";
import {
  DiscordIdentityRuntime,
  readDiscordChannelPermissions,
  readDiscordDirectory,
  type DiscordIdentityRuntimeOptions,
  type RuntimeLease,
} from "./discord-identity-runtime.ts";
import { ByobIdentityStore } from "../server/byob-store.ts";
import { ByobIdentityService } from "../server/byob-service.ts";
import {
  ByobCredentialVault,
  type SecretBackend,
  PrivateBotToken,
} from "../server/byob-vault.ts";
import type { ByobProvider } from "../server/byob-provider.ts";
import {
  ProjectScope,
  BotAlias,
  EventSubscriptions,
  RoutingIdentity,
  Snowflake,
  DiscordPermissions,
  hasPermissions,
  routingIdentity,
} from "../server/discord-capabilities.ts";
import type { DiscordPlatformRpcRequest } from "../server/discord-platform-rpc.ts";

import {
  unavailableEventSupport,
  type DiscordEventSupport,
} from "../server/discord-event-support.ts";

const Uuid = z.string().uuid();
const Channels = z
  .array(Snowflake)
  .min(1)
  .max(16)
  .refine((ids) => new Set(ids).size === ids.length);
const GuildAuthorization = z
  .object({
    identity: RoutingIdentity,
    guildId: Snowflake,
    channelIds: Channels,
    expiresAt: z.number().int().positive(),
  })
  .strict();
type GuildAuthorization = z.infer<typeof GuildAuthorization>;
export type DiscordPlatformRuntimeOptions = {
  // Explicit approved adapters only. No default key, backend or provider.
  secretBackend?: SecretBackend & { close?(): void | Promise<void> };
  provider?: ByobProvider;
  reservedApplicationIds: readonly string[];
  createClient?: DiscordIdentityRuntimeOptions["createClient"];
  managed?: {
    client: Client;
    startupIdentity: RoutingIdentity;
    currentIdentity: () => RoutingIdentity;
    available: () => boolean;
  };
  attachManagedGateway?: boolean;
  commandsAllowed?: boolean;
  privilegedEventApproval?(identity: RoutingIdentity): {
    guildMembers: boolean;
    messageContent: boolean;
  };
  operationTimeoutMs?: number;
  bindingLeaseMs?: number;
  ongoingInstallations?: readonly OngoingInstallationPolicy[];
  now?: () => number;
};

// Single broker owner of identity authority, vault ledger, project selection,
// human installation attestations and routing. Only a restricted trusted web
// socket may invoke call(); generated Workers have no access to this service.
export class DiscordPlatformRuntime {
  private identities: ByobIdentityStore;
  private byob?: ByobIdentityService;
  private vault?: ByobCredentialVault;
  private runtime: DiscordIdentityRuntime;
  private routing: DiscordRouting;
  private installations: DiscordInstallations;
  private unavailableInstallations = new Set<string>();
  private installationValidationGeneration = 0;
  private installationChecks = new Set<Promise<string>>();
  private managedLease?: Readonly<RoutingIdentity>;
  private detachManaged: CapabilityGatewayDetach = Object.assign(() => {}, {
    drain: async () => {},
  });
  private closed = false;
  private expensiveOperations = 0;
  private commandAdmissionClosed = false;
  private commandEffects = new Set<Promise<unknown>>();
  private commandPublishes = new Map<string, Promise<void>>();
  private capability: Omit<CapabilityGateway, "identity">;
  private managedCapabilityValue?: CapabilityGateway & {
    legacyMessageAdmission(guildId: string, channelId: string): boolean;
  };
  private now: () => number;
  constructor(
    private broker: Broker,
    private options: DiscordPlatformRuntimeOptions,
  ) {
    this.now = options.now ?? Date.now;
    if (
      options.bindingLeaseMs !== undefined &&
      (!Number.isSafeInteger(options.bindingLeaseMs) ||
        options.bindingLeaseMs < 1000 ||
        options.bindingLeaseMs > 86400000)
    )
      throw Error("Bounded installation lease policy required");
    this.identities = new ByobIdentityStore(broker.db);
    broker.db.exec(
      "CREATE TABLE IF NOT EXISTS discord_runtime_selections(owner TEXT,project TEXT,identity TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(owner,project)); CREATE TABLE IF NOT EXISTS discord_runtime_v2_admissions(owner TEXT,project TEXT,PRIMARY KEY(owner,project)); CREATE TABLE IF NOT EXISTS discord_runtime_guild_authorizations(owner TEXT,project TEXT,guild TEXT,json TEXT NOT NULL,PRIMARY KEY(owner,project,guild)); CREATE TABLE IF NOT EXISTS discord_runtime_project_fences(owner TEXT,project TEXT,PRIMARY KEY(owner,project)); CREATE TABLE IF NOT EXISTS discord_runtime_managed_identity(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS discord_runtime_command_publishes(owner TEXT,project TEXT,json TEXT NOT NULL,PRIMARY KEY(owner,project))",
    );
    if (options.managed) {
      const lease = RoutingIdentity.parse(options.managed.startupIdentity);
      if (lease.kind !== "managed" || lease.status !== "ready")
        throw Error("Verified managed startup identity required");
      const prior = broker.db
        .prepare("SELECT json FROM discord_runtime_managed_identity WHERE id=1")
        .get() as { json: string } | undefined;
      if (prior) {
        const stored = RoutingIdentity.parse(JSON.parse(prior.json));
        if (
          stored.identityId !== lease.identityId ||
          stored.applicationId !== lease.applicationId ||
          stored.botUserId !== lease.botUserId ||
          stored.credentialGeneration > lease.credentialGeneration ||
          (stored.status === "revoked" &&
            lease.credentialGeneration <= stored.credentialGeneration)
        )
          throw Error("Managed identity authority differs");
      }
      this.managedLease = Object.freeze(lease);
      broker.db
        .prepare(
          "INSERT INTO discord_runtime_managed_identity VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
        )
        .run(JSON.stringify(lease));
    }
    this.installations = new DiscordInstallations(
      broker.db,
      () => options.ongoingInstallations ?? [],
      this.now,
    );
    this.routing = new DiscordRouting(
      broker.db,
      {
        projectActive: (scope) => this.active(scope),
        releaseHash: (scope) => broker.capabilityRelease(scope)?.hash ?? null,
        releaseManifest: (scope) => broker.capabilityRelease(scope)?.manifest,
        identity: (scope, id) => {
          const selected = this.projectIdentity(scope);
          if (selected.identityId !== id)
            throw Error("Selected identity differs");
          return selected;
        },
        verifyInstallation: async (scope, identity, guildId, channelIds) => {
          const authorization = this.authorization(
            scope,
            identity,
            guildId,
            channelIds,
          );
          const deadline = Date.now() + (options.operationTimeoutMs ?? 5000);
          const channels = [];
          for (const channelId of channelIds) {
            if (Date.now() >= deadline)
              throw Error("Installation check expired");
            channels.push({
              channelId,
              guildId,
              type: "guild-text" as const,
              permissions: await this.channelPermissions(
                identity,
                guildId,
                channelId,
              ),
            });
            if (Date.now() >= deadline)
              throw Error("Installation check expired");
            this.authorization(scope, identity, guildId, channelIds);
          }
          this.authorization(scope, identity, guildId, channelIds);
          const allowance = broker.allowances.find(
            (a) => a.owner === scope.ownerId && a.bot === scope.projectId,
          );
          if (!allowance) throw Error("Existing hosting admission required");
          const policyExpiry =
            options.bindingLeaseMs === undefined
              ? authorization.expiresAt
              : this.now() + options.bindingLeaseMs;
          const expiresAt = Math.min(
            policyExpiry,
            allowance.expiresAt === null
              ? Infinity
              : Date.parse(allowance.expiresAt),
          );
          if (!Number.isSafeInteger(expiresAt) || expiresAt <= this.now())
            throw Error("Installation lease expired");
          return { expiresAt, channels };
        },
        installationCreated: (binding) => {
          const scope = {
            ownerId: binding.ownerId,
            projectId: binding.projectId,
          };
          const identity = this.projectIdentity(scope);
          const initial = this.authorization(
            scope,
            identity,
            binding.guildId,
            binding.channelIds,
          );
          return this.installations.issue(binding, identity, initial.expiresAt);
        },
        installationGranted: (binding) =>
          !this.unavailableInstallations.has(binding.bindingId) &&
          this.installations.granted(
            binding,
            this.projectIdentity({
              ownerId: binding.ownerId,
              projectId: binding.projectId,
            }),
          ),
        installationRevoked: (binding) => this.installations.revoke(binding),
        installationFenced: (scope) => this.installations.fence(scope),
        assertCommandApproval: (scope, binding) => {
          if (
            this.closed ||
            this.commandAdmissionClosed ||
            this.options.commandsAllowed !== true
          )
            throw Error("Command approval unavailable");
          if (!this.installations.granted(binding, this.projectIdentity(scope)))
            this.authorization(
              scope,
              this.projectIdentity(scope),
              binding.guildId,
              binding.channelIds,
            );
        },
        eventSupport: (identity) => this.eventSupport(identity),
        channelPermissions: (identity, guildId, channelId) =>
          this.channelPermissions(identity, guildId, channelId),
      },
      this.now,
    );
    broker.setDiscordRouting(this.routing);
    const capability = {
      routing: this.routing,
      actions: new DiscordActions(this.routing),
      execute: (
        scope: ProjectScope,
        event: Parameters<Broker["dispatchCapability"]>[1],
      ) => broker.dispatchCapability(scope, event),
    };
    this.capability = capability;
    if (this.managedLease)
      this.managedCapabilityValue = Object.freeze({
        ...capability,
        identity: this.managedLease,
        legacyMessageAdmission: (guildId: string, channelId: string) =>
          this.legacyMessageAdmission(guildId, channelId),
      });
    this.runtime = new DiscordIdentityRuntime({
      createClient: options.createClient,
      operationTimeoutMs: options.operationTimeoutMs,
      privilegedEventApproval: (identity) =>
        options.privilegedEventApproval?.({ ...identity, status: "ready" }) ?? {
          guildMembers: false,
          messageContent: false,
        },
      capability,
      isCurrent: (lease) => this.identityCurrent(lease),
      reportCredentialRevocation: async (lease) => {
        const owner = this.identityOwner(lease.identityId);
        if (owner && this.byob)
          return this.byob.reportCredentialRevocation(owner, lease);
      },
    });
    if (options.secretBackend && options.provider) {
      this.vault = new ByobCredentialVault(broker.db, options.secretBackend);
      this.byob = this.createByob();
    }
    if (
      options.managed &&
      options.attachManagedGateway !== false &&
      this.managedLease
    )
      this.detachManaged = attachCapabilityGateway(
        options.managed.client,
        { ...capability, identity: this.managedLease },
        () => this.managedReady(),
      );
  }
  private eventSupport(identity: RoutingIdentity): DiscordEventSupport {
    const intents =
      identity.kind === "managed" && this.managedReady()
        ? this.options.managed?.client.options.intents
        : this.runtime.connectedIntents(
            identity.identityId,
            identity.credentialGeneration,
          );
    const approval = this.options.privilegedEventApproval?.(identity);
    return {
      ...unavailableEventSupport,
      guildMembersApproved: approval?.guildMembers === true,
      messageContentApproved: approval?.messageContent === true,
      guildMembersIntent: intents?.has(GatewayIntentBits.GuildMembers) === true,
      messageContentIntent:
        intents?.has(GatewayIntentBits.MessageContent) === true,
      directMessagesIntent:
        intents?.has(GatewayIntentBits.DirectMessages) === true,
      reactionsIntent:
        intents?.has(GatewayIntentBits.GuildMessageReactions) === true,
    };
  }
  features() {
    return {
      byob: !!this.byob && !this.closed,
      bindings: !this.closed && (!!this.byob || !!this.managedLease),
      managedIdentity: !!this.managedLease && !this.closed,
      commands:
        this.options.commandsAllowed === true &&
        !this.closed &&
        (!!this.byob || !!this.managedLease),
    };
  }
  private saveCommandStatus(scope: ProjectScope, status: CommandSyncStatus) {
    this.broker.db
      .prepare(
        "INSERT INTO discord_runtime_command_publishes VALUES(?,?,?) ON CONFLICT(owner,project) DO UPDATE SET json=excluded.json",
      )
      .run(scope.ownerId, scope.projectId, JSON.stringify(status));
    return status;
  }
  commandStatus(scope: ProjectScope): CommandSyncStatus | undefined {
    this.assertActive(ProjectScope.parse(scope));
    const release = this.broker.capabilityRelease(scope);
    if (!release) return undefined;
    const row = this.broker.db
      .prepare(
        "SELECT json FROM discord_runtime_command_publishes WHERE owner=? AND project=?",
      )
      .get(scope.ownerId, scope.projectId) as { json: string } | undefined;
    const saved = row ? (JSON.parse(row.json) as CommandSyncStatus) : undefined;
    if (
      this.options.commandsAllowed !== true &&
      (release.manifest.commands.length || saved?.bindings)
    )
      return {
        state: "disabled",
        releaseHash: release.hash,
        bindings: 0,
        reason: "Command registration approval is disabled",
      };
    if (saved?.releaseHash === release.hash) {
      if (
        saved.state === "pending" &&
        !this.commandPublishes.has(JSON.stringify(scope))
      )
        return {
          ...saved,
          state: "uncertain",
          reason: "Publish interrupted; review owned command receipts",
        };
      if (
        (saved.state === "ready" &&
          this.routing
            .bindings(scope)
            .filter((b) => this.routing.bindingUsable(scope, b.bindingId))
            .length !== saved.bindings) ||
        (saved.state === "ready" &&
          (saved.bindings === 0 ||
            this.routing
              .bindings(scope)
              .filter((b) => this.routing.bindingUsable(scope, b.bindingId))
              .some((b) => {
                const record = this.routing.commandRecord(b.bindingId);
                return (
                  !record ||
                  record.phase !== "ready" ||
                  record.sourceHash !== release.hash
                );
              })))
      )
        return {
          ...saved,
          state: "blocked",
          reason:
            "Installation changed or expired; authorize and publish again",
        };
      return saved;
    }
    return {
      state: this.options.commandsAllowed === true ? "blocked" : "disabled",
      releaseHash: release.hash,
      bindings: 0,
      reason:
        this.options.commandsAllowed === true
          ? "Publish to reconcile this release's commands"
          : "Command registration approval is disabled",
    };
  }
  // Called only by the authenticated runner deploy path. HTTP returns pending
  // while the durable task runs; status polling reports its actual settlement.
  publishCommands(raw: ProjectScope, releaseHash: string): CommandSyncStatus {
    const scope = ProjectScope.parse(raw);
    this.broker.assertControlAdmission();
    if (this.commandAdmissionClosed) throw Error("Command service draining");
    this.assertActive(scope);
    const release = this.broker.capabilityRelease(scope);
    if (this.closed || !release || release.hash !== releaseHash)
      throw Error("Published release changed");
    const key = JSON.stringify(scope);
    if (this.commandPublishes.has(key)) return this.commandStatus(scope)!;
    const prior = this.commandStatus(scope);
    if (prior?.releaseHash === releaseHash && prior.state === "uncertain")
      return prior;
    const bindings = this.routing
      .bindings(scope)
      .filter((b) => this.routing.bindingUsable(scope, b.bindingId));
    const status = (
      state: CommandSyncStatus["state"],
      reason: string,
    ): CommandSyncStatus => ({
      state,
      releaseHash,
      bindings: bindings.length,
      reason,
    });
    if (
      !release.manifest.commands.length &&
      !this.routing
        .bindings(scope)
        .some((b) => this.routing.commandRecord(b.bindingId))
    )
      return this.saveCommandStatus(
        scope,
        status("not-required", "This release has no slash commands"),
      );
    if (this.options.commandsAllowed !== true)
      return this.saveCommandStatus(
        scope,
        status("disabled", "Command registration approval is disabled"),
      );
    if (!bindings.length)
      return this.saveCommandStatus(
        scope,
        status(
          "blocked",
          "Authorize a current Discord installation and publish again",
        ),
      );
    if (
      bindings.some(
        (b) => this.routing.commandRecord(b.bindingId)?.phase === "uncertain",
      )
    )
      return this.saveCommandStatus(
        scope,
        status(
          "uncertain",
          "Review partially settled owned commands before publishing again",
        ),
      );
    const pending = this.saveCommandStatus(
      scope,
      status("pending", "Code active; guild commands are reconciling"),
    );
    const task = Promise.resolve()
      .then(async () => {
        try {
          const identity = this.projectIdentity(scope);
          if (identity.kind === "byob")
            await this.byob!.ensureRuntime(scope, identity.identityId);
          // Complete all trusted preflight checks before the first Discord write.
          for (const b of bindings)
            await this.routing.assertCommandMutation(
              scope,
              b.bindingId,
              releaseHash,
            );
          for (const b of bindings) {
            if (
              this.closed ||
              this.broker.capabilityRelease(scope)?.hash !== releaseHash
            )
              throw Error("Published release changed");
            const plan = this.routing.planCommands(
              scope,
              b.bindingId,
              release.manifest,
              releaseHash,
            );
            if (plan.phase === "ready") continue;
            await this.registerBindingCommands(
              scope,
              b.bindingId,
              plan.digest,
              identity,
            );
          }
          if (
            this.closed ||
            this.broker.capabilityRelease(scope)?.hash !== releaseHash
          )
            throw Error("Published release changed");
          this.saveCommandStatus(
            scope,
            status("ready", "Code and owned guild commands match this release"),
          );
        } catch {
          const uncertain = bindings.some(
            (b) =>
              this.routing.commandRecord(b.bindingId)?.phase === "uncertain",
          );
          this.saveCommandStatus(
            scope,
            status(
              uncertain ? "uncertain" : "blocked",
              uncertain
                ? "Command effects may be partial; review owned receipts before retrying"
                : "Approval, installation, permissions or release changed; authorize and publish again",
            ),
          );
        }
      })
      .finally(() => this.commandPublishes.delete(key));
    this.commandPublishes.set(key, task);
    return pending;
  }
  private async registerBindingCommands(
    scope: ProjectScope,
    bindingId: string,
    digest: string,
    identity: RoutingIdentity,
  ) {
    if (identity.kind === "byob")
      return this.runtime.registerCommands(
        scope,
        bindingId,
        digest,
        identity.identityId,
        identity.credentialGeneration,
      );
    let cancelled = false;
    const work = registerGuildCommands(
      this.options.managed!.client,
      this.routing,
      scope,
      bindingId,
      digest,
      this.managedLease!,
      () =>
        !cancelled &&
        this.managedReady() &&
        !this.closed &&
        !this.commandAdmissionClosed,
    );
    this.commandEffects.add(work);
    void work.then(
      () => this.commandEffects.delete(work),
      () => this.commandEffects.delete(work),
    );
    return this.bounded(work, () => {
      cancelled = true;
    });
  }
  private createByob(assertOperation = () => {}) {
    if (!this.vault || !this.options.provider)
      throw Error("BYOB adapters unavailable");
    const reserved = new Set(this.options.reservedApplicationIds);
    if (this.managedLease) reserved.add(this.managedLease.applicationId);
    return new ByobIdentityService(
      this.identities,
      this.vault,
      this.options.provider,
      this.runtime,
      {
        assertProject: (ownerId, projectId) => {
          assertOperation();
          this.assertActive({ ownerId, projectId });
        },
        authorizeInstallation: async (scope, guildId, channelId) => {
          assertOperation();
          this.authorization(scope, this.projectIdentity(scope), guildId, [
            channelId,
          ]);
        },
        applicationAvailable: (id) => !reserved.has(id),
      },
    );
  }
  private async privateOperation<T>(
    operation: (service: ByobIdentityService) => Promise<T>,
  ) {
    let cancelled = false;
    const service = this.createByob(() => {
      if (cancelled) throw Error("Discord operation cancelled");
    });
    try {
      return await this.bounded(operation(service), () => {
        cancelled = true;
      });
    } finally {
      cancelled = true;
    }
  }
  get managedCapability():
    | (CapabilityGateway & {
        legacyMessageAdmission(guildId: string, channelId: string): boolean;
      })
    | undefined {
    return this.managedCapabilityValue;
  }
  legacyMessageAdmission(guildId: string, channelId: string) {
    if (!this.managedReady()) return false;
    const allowance = this.broker.allowances.find(
      (a) => a.guildId === guildId && a.channelIds.includes(channelId),
    );
    if (
      !allowance ||
      !this.active({ ownerId: allowance.owner, projectId: allowance.bot })
    )
      return false;
    return (
      !this.broker.db
        .prepare(
          "SELECT 1 FROM discord_runtime_v2_admissions WHERE owner=? AND project=?",
        )
        .get(allowance.owner, allowance.bot) &&
      !this.broker.db
        .prepare(
          "SELECT 1 FROM discord_bindings WHERE json_extract(json,'$.ownerId')=? AND json_extract(json,'$.projectId')=?",
        )
        .get(allowance.owner, allowance.bot)
    );
  }
  revokeManagedCredential() {
    if (this.closed || !this.managedLease) return { revoked: false };
    const row = this.broker.db
      .prepare("SELECT json FROM discord_runtime_managed_identity WHERE id=1")
      .get() as { json: string } | undefined;
    if (!row) return { revoked: false };
    const identity = RoutingIdentity.parse(JSON.parse(row.json));
    if (
      identity.status !== "ready" ||
      identity.identityId !== this.managedLease.identityId ||
      identity.applicationId !== this.managedLease.applicationId ||
      identity.credentialGeneration !== this.managedLease.credentialGeneration
    )
      return { revoked: false };
    this.broker.db.exec("BEGIN IMMEDIATE");
    try {
      this.broker.db
        .prepare(
          "UPDATE discord_runtime_managed_identity SET json=? WHERE id=1",
        )
        .run(JSON.stringify({ ...identity, status: "revoked" }));
      this.broker.db
        .prepare(
          "UPDATE discord_bindings SET json=json_set(json,'$.state','revoked') WHERE json_extract(json,'$.identityId')=? AND json_extract(json,'$.credentialGeneration')=?",
        )
        .run(identity.identityId, identity.credentialGeneration);
      this.broker.db
        .prepare(
          "DELETE FROM discord_runtime_guild_authorizations WHERE json_extract(json,'$.identity.identityId')=? AND json_extract(json,'$.identity.credentialGeneration')=?",
        )
        .run(identity.identityId, identity.credentialGeneration);
      this.broker.db.exec("COMMIT");
      return { revoked: true };
    } catch {
      this.broker.db.exec("ROLLBACK");
      throw Error("Managed identity fence unavailable");
    }
  }
  private active(scope: ProjectScope) {
    return (
      !this.closed &&
      this.broker.capabilityProjectActive(scope) &&
      !this.broker.db
        .prepare(
          "SELECT 1 FROM discord_runtime_project_fences WHERE owner=? AND project=?",
        )
        .get(scope.ownerId, scope.projectId)
    );
  }
  private assertActive(scope: ProjectScope) {
    ProjectScope.parse(scope);
    if (!this.active(scope))
      throw Error("Existing hosted project admission required");
  }
  private identityOwner(id: string) {
    const row = this.broker.db
      .prepare("SELECT owner FROM byob_identities WHERE id=?")
      .get(id) as { owner: string } | undefined;
    return row?.owner;
  }
  private managedCurrent() {
    try {
      if (this.closed || !this.managedLease || !this.options.managed)
        return false;
      const durable = this.broker.db
        .prepare("SELECT json FROM discord_runtime_managed_identity WHERE id=1")
        .get() as { json: string } | undefined;
      const current = RoutingIdentity.parse(
        this.options.managed.currentIdentity(),
      );
      return (
        !!durable &&
        JSON.stringify(RoutingIdentity.parse(JSON.parse(durable.json))) ===
          JSON.stringify(this.managedLease) &&
        JSON.stringify(current) === JSON.stringify(this.managedLease)
      );
    } catch {
      return false;
    }
  }
  private managedReady() {
    try {
      return (
        this.managedCurrent() &&
        this.options.managed!.available() &&
        this.options.managed!.client.isReady() &&
        this.options.managed!.client.application?.id ===
          this.managedLease!.applicationId &&
        this.options.managed!.client.user?.id === this.managedLease!.botUserId
      );
    } catch {
      return false;
    }
  }
  private identityCurrent(lease: RuntimeLease) {
    if (this.closed) return false;
    const ownerId = this.identityOwner(lease.identityId);
    if (!ownerId) return false;
    try {
      const id = this.identities.get(ownerId, lease.identityId);
      return (
        id.kind === lease.kind &&
        id.botUserId === lease.botUserId &&
        this.identities.isCurrent({ ...lease, ownerId })
      );
    } catch {
      return false;
    }
  }
  private selected(scope: ProjectScope) {
    return this.broker.db
      .prepare(
        "SELECT identity,kind FROM discord_runtime_selections WHERE owner=? AND project=?",
      )
      .get(scope.ownerId, scope.projectId) as
      { identity: string; kind: "byob" | "managed" } | undefined;
  }
  private projectIdentity(scope: ProjectScope): RoutingIdentity {
    this.assertActive(scope);
    const selected = this.selected(scope);
    if (!selected) throw Error("Select an identity first");
    if (selected.kind === "managed") {
      if (
        !this.managedCurrent() ||
        this.managedLease!.identityId !== selected.identity
      )
        throw Error("Managed identity unavailable");
      return { ...this.managedLease! };
    }
    if (!this.byob) throw Error("BYOB adapters unavailable");
    return routingIdentity(
      this.byob.getAuthorizedIdentity(scope, selected.identity),
    );
  }
  selectionGet(scope: ProjectScope) {
    this.assertActive(scope);
    const selected = this.selected(scope);
    let identity: RoutingIdentity | null = null;
    try {
      identity = this.projectIdentity(scope);
    } catch {}
    return {
      selectedIdentityId: selected?.identity ?? null,
      identity,
      managedIdentity: this.managedCurrent() ? { ...this.managedLease! } : null,
    };
  }
  selectionSet(scope: ProjectScope, identityId: string) {
    this.assertActive(scope);
    Uuid.parse(identityId);
    let kind: "managed" | "byob";
    if (this.managedLease?.identityId === identityId && this.managedCurrent())
      kind = "managed";
    else {
      if (!this.byob) throw Error("BYOB adapters unavailable");
      this.byob.getAuthorizedIdentity(scope, identityId);
      kind = "byob";
    }
    const old = this.selected(scope);
    if (
      !old &&
      Number(
        this.broker.db
          .prepare("SELECT count(*) n FROM discord_runtime_selections")
          .get()!.n,
      ) >= 160
    )
      throw Error("Selection capacity reached");
    this.broker.db
      .prepare(
        "INSERT INTO discord_runtime_selections VALUES(?,?,?,?) ON CONFLICT(owner,project) DO UPDATE SET identity=excluded.identity,kind=excluded.kind",
      )
      .run(scope.ownerId, scope.projectId, identityId, kind);
    this.broker.db
      .prepare(
        "INSERT OR IGNORE INTO discord_runtime_v2_admissions VALUES(?,?)",
      )
      .run(scope.ownerId, scope.projectId);
    this.broker.db
      .prepare(
        "DELETE FROM discord_runtime_guild_authorizations WHERE owner=? AND project=?",
      )
      .run(scope.ownerId, scope.projectId);
    return this.selectionGet(scope);
  }
  guildAuthorize(scope: ProjectScope, input: unknown) {
    this.assertActive(scope);
    const authorization = GuildAuthorization.parse(input),
      identity = this.projectIdentity(scope);
    if (
      JSON.stringify(identity) !== JSON.stringify(authorization.identity) ||
      authorization.expiresAt <= this.now() ||
      authorization.expiresAt > this.now() + 300000
    )
      throw Error("Guild authorization lease differs or expired");
    const existing = this.broker.db
      .prepare(
        "SELECT 1 FROM discord_runtime_guild_authorizations WHERE owner=? AND project=? AND guild=?",
      )
      .get(scope.ownerId, scope.projectId, authorization.guildId);
    if (
      !existing &&
      Number(
        this.broker.db
          .prepare(
            "SELECT count(*) n FROM discord_runtime_guild_authorizations",
          )
          .get()!.n,
      ) >= 10000
    )
      throw Error("Guild authorization capacity reached");
    this.broker.db
      .prepare(
        "INSERT INTO discord_runtime_guild_authorizations VALUES(?,?,?,?) ON CONFLICT(owner,project,guild) DO UPDATE SET json=excluded.json",
      )
      .run(
        scope.ownerId,
        scope.projectId,
        authorization.guildId,
        JSON.stringify(authorization),
      );
    return { authorized: true, expiresAt: authorization.expiresAt };
  }
  private authorization(
    scope: ProjectScope,
    identity: RoutingIdentity,
    guildId: string,
    channelIds: string[],
  ): GuildAuthorization {
    const selected = this.projectIdentity(scope);
    const row = this.broker.db
      .prepare(
        "SELECT json FROM discord_runtime_guild_authorizations WHERE owner=? AND project=? AND guild=?",
      )
      .get(scope.ownerId, scope.projectId, guildId) as
      { json: string } | undefined;
    if (!row) throw Error("Fresh human guild authorization required");
    const authorization = GuildAuthorization.parse(JSON.parse(row.json));
    if (
      JSON.stringify(selected) !== JSON.stringify(identity) ||
      JSON.stringify(identity) !== JSON.stringify(authorization.identity) ||
      authorization.expiresAt <= this.now() ||
      channelIds.some((id) => !authorization.channelIds.includes(id))
    )
      throw Error("Guild authorization expired or differs");
    return authorization;
  }
  private async channelPermissions(
    identity: RoutingIdentity,
    guildId: string,
    channelId: string,
  ) {
    if (identity.kind === "managed") {
      if (
        !this.managedLease ||
        JSON.stringify(identity) !== JSON.stringify(this.managedLease) ||
        !this.managedReady()
      )
        throw Error("Managed transport unavailable");
      return this.bounded(
        readDiscordChannelPermissions(
          this.options.managed!.client,
          this.managedLease,
          guildId,
          channelId,
          () => this.managedReady(),
        ),
      );
    }
    return this.runtime.channelPermissions(
      identity.identityId,
      identity.credentialGeneration,
      guildId,
      channelId,
    );
  }
  private async bounded<T>(operation: Promise<T>, onTimeout?: () => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            onTimeout?.();
            reject(Error("Discord operation unavailable"));
          }, this.options.operationTimeoutMs ?? 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  projectFence(scope: ProjectScope) {
    ProjectScope.parse(scope);
    this.broker.db
      .prepare(
        "INSERT OR IGNORE INTO discord_runtime_project_fences VALUES(?,?)",
      )
      .run(scope.ownerId, scope.projectId);
    this.routing.fenceProject(scope);
    this.broker.db
      .prepare(
        "DELETE FROM discord_runtime_guild_authorizations WHERE owner=? AND project=?",
      )
      .run(scope.ownerId, scope.projectId);
    this.broker.db
      .prepare(
        "DELETE FROM discord_runtime_selections WHERE owner=? AND project=?",
      )
      .run(scope.ownerId, scope.projectId);
    return { fenced: true };
  }
  async reconcile() {
    if (this.byob) await this.byob.reconcile();
    const selections = this.broker.db
      .prepare("SELECT owner,project FROM discord_runtime_selections")
      .all() as { owner: string; project: string }[];
    for (const selected of selections) {
      const scope = { ownerId: selected.owner, projectId: selected.project };
      if (!this.active(scope)) {
        this.projectFence(scope);
        continue;
      }
      try {
        const identity = this.projectIdentity(scope);
        if (
          identity.kind === "byob" &&
          this.routing
            .bindings(scope)
            .some((b) => this.routing.bindingUsable(scope, b.bindingId))
        ) {
          await this.byob!.ensureRuntime(scope, identity.identityId);
          for (const binding of this.routing
            .bindings(scope)
            .filter((b) => this.routing.bindingUsable(scope, b.bindingId)))
            await this.routing.assertInstallation(scope, binding.bindingId);
        }
      } catch {
        try {
          const identity = this.projectIdentity(scope);
          if (identity.kind === "byob")
            await this.runtime.stop(
              identity.identityId,
              identity.credentialGeneration,
            );
        } catch {}
        // Metadata/readiness remains visible for human recovery. No revoked
        // identity, expired binding or failed transport is silently reactivated.
      }
    }
  }
  hasManagedOngoingInstallations() {
    if (!this.managedLease || this.closed) return false;
    return !!this.broker.db
      .prepare(
        "SELECT 1 FROM discord_bindings WHERE json_extract(json,'$.identityId')=? AND json_extract(json,'$.installationId') IS NOT NULL AND json_extract(json,'$.state')='active' LIMIT 1",
      )
      .get(this.managedLease.identityId);
  }
  async revalidateManagedInstallations() {
    if (
      !this.options.managed ||
      !this.managedLease ||
      this.closed ||
      !this.managedCurrent()
    )
      throw Error("Managed installation unavailable");
    const lease = this.managedLease;
    const generation = ++this.installationValidationGeneration;
    const selections = this.broker.db
      .prepare(
        "SELECT owner,project FROM discord_runtime_selections WHERE identity=?",
      )
      .all(lease.identityId) as { owner: string; project: string }[];
    const installations = selections.flatMap((selected) => {
      const scope = { ownerId: selected.owner, projectId: selected.project };
      if (!this.active(scope)) return [];
      return this.routing
        .bindings(scope)
        .filter((b) => b.installationId && b.state === "active")
        .map((binding) => ({ scope, binding }));
    });
    for (const { binding } of installations)
      this.unavailableInstallations.add(binding.bindingId);
    for (const { scope, binding } of installations) {
      // Shared transport authority is independent from each installation.
      // A failed tenant can never disable the Client for unrelated projects.
      try {
        if (!this.installations.granted(binding, this.projectIdentity(scope)))
          throw Error("Installation authority unavailable");
        for (const channelId of binding.channelIds) {
          if (this.closed) throw Error("Managed installation unavailable");
          const check = readDiscordChannelPermissions(
            this.options.managed.client,
            lease,
            binding.guildId,
            channelId,
            () =>
              !this.closed &&
              generation === this.installationValidationGeneration &&
              this.managedCurrent() &&
              this.options.managed!.client.isReady(),
          );
          this.installationChecks.add(check);
          void check
            .finally(() => this.installationChecks.delete(check))
            .catch(() => {});
          const permissions = await this.bounded(check);
          if (
            this.closed ||
            generation !== this.installationValidationGeneration ||
            !hasPermissions(
              permissions,
              DiscordPermissions.view | DiscordPermissions.send,
            )
          )
            throw Error("Installation permissions unavailable");
        }
        this.unavailableInstallations.delete(binding.bindingId);
        this.routing.guard(scope, binding.bindingId);
      } catch {
        if (generation === this.installationValidationGeneration)
          this.unavailableInstallations.add(binding.bindingId);
      }
    }
    if (
      this.closed ||
      !this.managedCurrent() ||
      !this.options.managed.client.isReady()
    )
      throw Error("Managed transport unavailable");
  }
  private async directory(scope: ProjectScope, input: unknown) {
    const body = z
      .object({
        guildId: Snowflake,
        expiresAt: z.number().int().positive(),
        managed: z.boolean().default(false),
      })
      .strict()
      .parse(input);
    // Trusted web supplies a verified owner/session guild attestation. Discovery
    // is read-only and may precede hosting enrollment; it cannot admit a tenant.
    const selected = body.managed ? undefined : this.selected(scope);
    const scopeHash = createHash("sha256")
      .update(JSON.stringify([scope.ownerId, scope.projectId]))
      .digest("hex");
    const guard = () => {
      if (
        this.closed ||
        (!body.managed &&
          JSON.stringify(this.selected(scope)) !== JSON.stringify(selected)) ||
        this.broker.db
          .prepare("SELECT 1 FROM bot_tombstones WHERE scope=?")
          .get(scopeHash) ||
        body.expiresAt <= this.now() ||
        body.expiresAt > this.now() + 300000 ||
        this.broker.db
          .prepare(
            "SELECT 1 FROM discord_runtime_project_fences WHERE owner=? AND project=?",
          )
          .get(scope.ownerId, scope.projectId)
      )
        throw Error("Discovery authority expired");
    };
    guard();
    if (selected?.kind === "byob") {
      const identity = this.projectIdentity(scope);
      const result = await this.runtime.directory(
        identity.identityId,
        identity.credentialGeneration,
        body.guildId,
      );
      guard();
      if (
        JSON.stringify(this.projectIdentity(scope)) !== JSON.stringify(identity)
      )
        throw Error("Discovery identity changed");
      return result;
    }
    if (!this.managedReady() || !this.managedLease || !this.options.managed)
      throw Error("Managed transport unavailable");
    const result = await this.bounded(
      readDiscordDirectory(
        this.options.managed.client,
        this.managedLease,
        body.guildId,
        () => {
          try {
            guard();
            return this.managedReady();
          } catch {
            return false;
          }
        },
      ),
    );
    guard();
    if (!this.managedReady()) throw Error("Discovery transport changed");
    return result;
  }
  async call(input: DiscordPlatformRpcRequest): Promise<unknown> {
    let privateInput: { token?: string } | undefined;
    let expensive = false;
    try {
      if (input.method === "features") return this.features();
      const scope = ProjectScope.parse(input.scope),
        payload = input.payload;
      if (input.method === "project.fence") return this.projectFence(scope);
      if (input.method !== "directory.channels") this.assertActive(scope);
      if (
        [
          "directory.channels",
          "identity.connect",
          "identity.rotate",
          "identity.readiness",
          "identity.profile",
          "binding.proof",
          "commands.register",
        ].includes(input.method)
      ) {
        if (this.expensiveOperations >= 4)
          throw Error("Discord operation capacity reached");
        this.expensiveOperations++;
        expensive = true;
      }
      const identityId = () =>
        z.object({ identityId: Uuid }).strict().parse(payload).identityId;
      switch (input.method) {
        case "directory.channels":
          return await this.directory(scope, payload);
        case "identity.list":
          return { identities: this.byob ? this.byob.list(scope) : [] };
        case "identity.connect": {
          if (!this.byob) throw Error("BYOB adapters unavailable");
          const body = z
            .object({
              applicationId: Snowflake,
              token: PrivateBotToken,
              consent: z.literal(true),
            })
            .strict()
            .parse(payload);
          privateInput = body;
          return await this.privateOperation((service) =>
            service.connect(scope, body),
          );
        }
        case "identity.rotate": {
          if (!this.byob) throw Error("BYOB adapters unavailable");
          const body = z
            .object({
              identityId: Uuid,
              token: PrivateBotToken,
              consent: z.literal(true),
            })
            .strict()
            .parse(payload);
          privateInput = body;
          return await this.privateOperation((service) =>
            service.rotate(scope, body.identityId, {
              token: body.token,
              consent: true,
            }),
          );
        }
        case "identity.disconnect": {
          if (!this.byob) throw Error("BYOB adapters unavailable");
          const body = z
            .object({ identityId: Uuid, remove: z.boolean() })
            .strict()
            .parse(payload);
          return await this.byob.disconnect(
            scope,
            body.identityId,
            body.remove,
          );
        }
        case "identity.readiness": {
          if (!this.byob) throw Error("BYOB adapters unavailable");
          const body = z
            .object({
              identityId: Uuid,
              guildId: Snowflake,
              channelId: Snowflake,
            })
            .strict()
            .parse(payload);
          return await this.privateOperation((service) =>
            service.readiness(
              scope,
              body.identityId,
              body.guildId,
              body.channelId,
            ),
          );
        }
        case "identity.profile": {
          if (!this.byob) throw Error("BYOB adapters unavailable");
          const body = z
            .object({ identityId: Uuid, input: ByobProfileInput })
            .strict()
            .parse(payload);
          return await this.privateOperation((service) =>
            service.profile(scope, body.identityId, body.input),
          );
        }
        case "selection.get":
          return this.selectionGet(scope);
        case "selection.set":
          return this.selectionSet(scope, identityId());
        case "guild.authorize":
          return this.guildAuthorize(scope, payload);
        case "binding.list":
          return {
            capabilities: this.routing.eventCapabilities({
              ...scope,
              identityId: this.projectIdentity(scope).identityId,
            }),
            bindings: this.routing.bindings(scope).map((b) => ({
              bindingId: b.bindingId,
              guildId: b.guildId,
              channelIds: b.channelIds,
              selector: b.selector,
              alias: b.alias,
              events: b.events,
              capabilities: this.routing.eventCapabilities(b),
              topLevelCommands: this.routing.commandRecord(b.bindingId)
                ?.topLevel
                ? this.routing
                    .commandRecord(b.bindingId)
                    ?.manifest.commands.map((c) => c.name)
                : undefined,
              defaultMessages: b.defaultMessages,
              expiresAt: b.expiresAt,
              state: b.state,
              usable: this.routing.bindingUsable(scope, b.bindingId),
              commandRoot: this.routing.commandRecord(b.bindingId)?.root,
            })),
          };
        case "binding.proof": {
          const body = z
            .object({
              guildId: Snowflake,
              channelIds: Channels,
              defaultMessages: z.boolean(),
              alias: BotAlias.optional(),
              events: EventSubscriptions.optional(),
            })
            .strict()
            .parse(payload);
          const selected = this.projectIdentity(scope);
          if (selected.kind === "byob")
            await this.byob!.ensureRuntime(scope, selected.identityId);
          return await this.bounded(
            this.routing.issueBindingProof(scope, {
              ...body,
              identityId: selected.identityId,
            }),
          );
        }
        case "binding.bind": {
          const proof = z
            .object({ proofId: Uuid, expiresAt: z.number().int().positive() })
            .strict()
            .parse(payload);
          const row = this.broker.db
            .prepare("SELECT json FROM discord_binding_proofs WHERE id=?")
            .get(proof.proofId) as { json: string } | undefined;
          if (!row) throw Error("Binding proof unavailable");
          const saved = JSON.parse(row.json),
            savedScope = ProjectScope.parse(saved.scope);
          if (
            savedScope.ownerId !== scope.ownerId ||
            savedScope.projectId !== scope.projectId
          )
            throw Error("Binding proof scope differs");
          this.authorization(
            scope,
            RoutingIdentity.parse(saved.identity),
            Snowflake.parse(saved.selection.guildId),
            Channels.parse(saved.selection.channelIds),
          );
          return { bindingId: this.routing.bind(scope, proof).bindingId };
        }
        case "binding.disconnect": {
          const body = z.object({ bindingId: Uuid }).strict().parse(payload);
          this.routing.revokeBinding(scope, body.bindingId);
          return { disconnected: true };
        }
        case "commands.plan": {
          this.broker.assertControlAdmission();
          if (this.options.commandsAllowed !== true)
            throw Error("Command registration disabled");
          if (this.commandPublishes.has(JSON.stringify(scope)))
            throw Error("Publish command reconciliation in progress");
          const body = z.object({ bindingId: Uuid }).strict().parse(payload),
            release = this.broker.capabilityRelease(scope);
          if (!release) throw Error("Active immutable release required");
          return this.routing.planCommands(
            scope,
            body.bindingId,
            release.manifest,
            release.hash,
          );
        }
        case "commands.register": {
          this.broker.assertControlAdmission();
          if (this.options.commandsAllowed !== true)
            throw Error("Command registration disabled");
          const body = z
            .object({
              bindingId: Uuid,
              digest: z.string().regex(/^[a-f0-9]{64}$/),
              confirm: z.literal(true),
            })
            .strict()
            .parse(payload);
          const identity = this.projectIdentity(scope);
          if (this.commandPublishes.has(JSON.stringify(scope)))
            throw Error("Publish command reconciliation in progress");
          return await this.registerBindingCommands(
            scope,
            body.bindingId,
            body.digest,
            identity,
          );
        }
        default:
          throw Error("Unsupported Discord platform operation");
      }
    } catch {
      throw Error("Discord platform operation unavailable");
    } finally {
      if (expensive) this.expensiveOperations--;
      if (privateInput) privateInput.token = "";
      if (
        (input.method === "identity.connect" ||
          input.method === "identity.rotate") &&
        input.payload &&
        typeof input.payload === "object"
      )
        Reflect.deleteProperty(input.payload, "token");
    }
  }
  async drainCommands() {
    this.commandAdmissionClosed = true;
    await Promise.all([...this.commandPublishes.values()]);
    await Promise.all(
      [...this.commandEffects].map((work) => work.catch(() => {})),
    );
    await this.runtime.drainCommands();
  }
  async close() {
    await this.drainCommands();
    await Promise.allSettled([...this.installationChecks]);
    this.closed = true;
    this.detachManaged();
    await this.detachManaged.drain();
    await Promise.all([...this.commandPublishes.values()]);
    try {
      await this.runtime.close();
    } finally {
      try {
        if (this.byob) await this.byob.reconcile();
      } finally {
        await this.options.secretBackend?.close?.();
      }
    }
    // The injected managed Client remains owned by its approved legacy host.
  }
}
