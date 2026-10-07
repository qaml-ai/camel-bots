import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CapabilityEvent,
  BotAlias,
  EventSubscriptions,
  Name,
  CommandManifest,
  ProjectScope,
  RoutingIdentity,
  Snowflake,
  commandArguments,
  DiscordPermissions,
  hasPermissions,
  type Command,
} from "../server/discord-capabilities.ts";

import {
  assertSubscriptions,
  eventCapabilityStatus,
  unavailableEventSupport,
  unavailableEventCapabilityView,
  type DiscordEventSupport,
} from "../server/discord-event-support.ts";

const Selection = z
  .object({
    identityId: z.string().uuid(),
    guildId: Snowflake,
    channelIds: z.array(Snowflake).min(1).max(16),
    defaultMessages: z.boolean(),
    alias: BotAlias.optional(),
    events: EventSubscriptions.default(() => EventSubscriptions.parse({})),
  })
  .strict()
  .refine(
    (s) => new Set(s.channelIds).size === s.channelIds.length,
    "Duplicate channel",
  );
export type BindingSelection = z.infer<typeof Selection>;
const Proof = z
  .object({ proofId: z.string().uuid(), expiresAt: z.number().int() })
  .strict();
const Binding = z
  .object({
    ...ProjectScope.shape,
    ...Selection.shape,
    bindingId: z.string().uuid(),
    applicationId: Snowflake,
    credentialGeneration: z.number().int().positive(),
    selector: z.string(),
    expiresAt: z.number().int().nullable(),
    installationId: z.string().uuid().optional(),
    state: z.enum(["active", "revoked"]),
  })
  .strict();
export type DiscordBinding = z.infer<typeof Binding>;
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const hash = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const scopeKey = (scope: ProjectScope) =>
  hash([scope.ownerId, scope.projectId]);
const projectScope = (scope: ProjectScope) =>
  ProjectScope.parse({ ownerId: scope.ownerId, projectId: scope.projectId });
type CommandRecord = {
  bindingId: string;
  root: string;
  manifest: CommandManifest;
  sourceHash: string;
  digest: string;
  commandId?: string;
  topLevel?: boolean;
  commandIds?: Record<string, string>;
  ownedRoots?: Record<string, string>;
  phase: "planned" | "ready" | "uncertain";
};
export interface RoutingAuthority {
  // These callbacks belong to the authenticated platform, never request fields.
  projectActive(scope: ProjectScope): boolean;
  releaseHash(scope: ProjectScope): string | null;
  releaseManifest(scope: ProjectScope): unknown;
  identity(scope: ProjectScope, identityId: string): RoutingIdentity;
  verifyInstallation(
    scope: ProjectScope,
    identity: RoutingIdentity,
    guildId: string,
    channelIds: string[],
  ): Promise<{
    expiresAt: number;
    channels: {
      channelId: string;
      guildId: string;
      type: "guild-text";
      permissions: string;
    }[];
  }>;
  assertCommandApproval?(scope: ProjectScope, binding: DiscordBinding): void;
  installationCreated?(binding: DiscordBinding): string | undefined;
  installationGranted?(binding: DiscordBinding): boolean;
  installationRevoked?(binding: DiscordBinding): void;
  installationFenced?(scope: ProjectScope): void;
  eventSupport?(identity: RoutingIdentity): DiscordEventSupport;
  channelPermissions(
    identity: RoutingIdentity,
    guildId: string,
    channelId: string,
  ): Promise<string>;
}
export class DiscordRouting {
  constructor(
    readonly db: DatabaseSync,
    private authority: RoutingAuthority,
    readonly now = Date.now,
  ) {
    db.exec(
      "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS discord_bindings(id TEXT PRIMARY KEY,scope TEXT NOT NULL,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS discord_binding_proofs(id TEXT PRIMARY KEY,scope TEXT NOT NULL,json TEXT NOT NULL,consumed INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS discord_commands(binding TEXT PRIMARY KEY,application TEXT NOT NULL,guild TEXT NOT NULL,root TEXT NOT NULL,json TEXT NOT NULL,UNIQUE(application,guild,root)); CREATE TABLE IF NOT EXISTS discord_components(id TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS discord_project_fences(scope TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS discord_rate_limits(scope TEXT,window INTEGER,count INTEGER,PRIMARY KEY(scope,window))",
    );
    for (const row of db
      .prepare("SELECT id,scope,json FROM discord_bindings")
      .all() as { id: string; scope: string; json: string }[]) {
      const b = Binding.parse(JSON.parse(row.json));
      if (row.id !== b.bindingId || row.scope !== scopeKey(b))
        throw Error("Persisted binding identity conflict");
    }
  }
  private active(scope: ProjectScope) {
    const projection = projectScope(scope);
    if (
      this.db
        .prepare("SELECT 1 FROM discord_project_fences WHERE scope=?")
        .get(scopeKey(scope)) ||
      !this.authority.projectActive(projection)
    )
      throw Error("Project deleted or unauthorized");
  }
  identity(scope: ProjectScope, id: string) {
    this.active(scope);
    const value = RoutingIdentity.parse(
      this.authority.identity(projectScope(scope), id),
    );
    if (value.identityId !== id || value.status !== "ready")
      throw Error("Identity unavailable");
    return value;
  }
  private bounded(
    table: "discord_binding_proofs" | "discord_bindings" | "discord_commands",
    max: number,
  ) {
    if (
      Number(
        (
          this.db.prepare(`SELECT count(*) n FROM ${table}`).get() as {
            n: number;
          }
        ).n,
      ) >= max
    )
      throw Error("Discord registry quota");
  }
  async issueBindingProof(scope: ProjectScope, input: unknown) {
    scope = ProjectScope.parse(scope);
    const selection = Selection.parse(input),
      identity = this.identity(scope, selection.identityId);
    assertSubscriptions(identity, selection.events, this.support(identity));
    this.bounded("discord_binding_proofs", 10000);
    const installation = z
      .object({
        expiresAt: z.number().int().positive(),
        channels: z
          .array(
            z
              .object({
                channelId: Snowflake,
                guildId: Snowflake,
                type: z.literal("guild-text"),
                permissions: z.string().regex(/^\d{1,20}$/),
              })
              .strict(),
          )
          .max(16),
      })
      .strict()
      .parse(
        await this.authority.verifyInstallation(
          scope,
          identity,
          selection.guildId,
          selection.channelIds,
        ),
      );
    const current = this.identity(scope, identity.identityId);
    if (
      current.applicationId !== identity.applicationId ||
      current.credentialGeneration !== identity.credentialGeneration ||
      installation.expiresAt <= this.now() ||
      installation.channels.length !== selection.channelIds.length ||
      selection.channelIds.some(
        (id) =>
          !installation.channels.some(
            (c) =>
              c.channelId === id &&
              c.guildId === selection.guildId &&
              c.type === "guild-text" &&
              hasPermissions(
                c.permissions,
                DiscordPermissions.view | DiscordPermissions.send,
              ),
          ),
      )
    )
      throw Error("Installation/permission proof denied");
    const proof = {
      proofId: randomUUID(),
      expiresAt: Math.min(this.now() + 60000, installation.expiresAt),
    };
    this.db
      .prepare(
        "INSERT INTO discord_binding_proofs(id,scope,json) VALUES(?,?,?)",
      )
      .run(
        proof.proofId,
        scopeKey(scope),
        JSON.stringify({
          scope,
          selection,
          identity,
          proof,
          installationExpiresAt: installation.expiresAt,
        }),
      );
    return proof;
  }
  bind(scope: ProjectScope, input: unknown) {
    scope = ProjectScope.parse(scope);
    const proof = Proof.parse(input);
    this.active(scope);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT scope,json,consumed FROM discord_binding_proofs WHERE id=?",
        )
        .get(proof.proofId) as
        { scope: string; json: string; consumed: number } | undefined;
      if (!row || row.scope !== scopeKey(scope) || row.consumed)
        throw Error("Binding proof unavailable");
      const saved = JSON.parse(row.json),
        selection = Selection.parse(saved.selection),
        identity = this.identity(scope, selection.identityId);
      if (
        proof.expiresAt !== saved.proof.expiresAt ||
        proof.expiresAt <= this.now() ||
        identity.applicationId !== saved.identity.applicationId ||
        identity.credentialGeneration !== saved.identity.credentialGeneration
      )
        throw Error("Binding proof expired or identity changed");
      assertSubscriptions(identity, selection.events, this.support(identity));
      this.bounded("discord_bindings", 160);
      if (
        this.bindings(scope).filter((b) => this.bindingUsable(b, b.bindingId))
          .length >= 4
      )
        throw Error("Project binding quota");
      for (const old of this.allBindings())
        if (
          old.state === "active" &&
          (old.expiresAt === null || old.expiresAt > this.now()) &&
          old.applicationId === identity.applicationId &&
          old.guildId === selection.guildId
        ) {
          if (!this.bindingUsable(old, old.bindingId)) continue;
          if (
            old.ownerId === scope.ownerId &&
            old.projectId === scope.projectId
          )
            throw Error(
              "Use one binding per project and server; authorize channels together",
            );
          if (selection.alias && old.alias === selection.alias)
            throw Error("Bot alias already used in this server");
          if (
            old.events.nonMentionMessages &&
            selection.events.nonMentionMessages &&
            selection.channelIds.some((c) => old.channelIds.includes(c))
          )
            throw Error("Nonmention message route conflict");
          if (
            old.defaultMessages &&
            selection.defaultMessages &&
            selection.channelIds.some((c) => old.channelIds.includes(c))
          )
            throw Error("Discord default route conflict");
        }
      const binding = Binding.parse({
        ...scope,
        ...selection,
        bindingId: randomUUID(),
        applicationId: identity.applicationId,
        credentialGeneration: identity.credentialGeneration,
        selector: selection.alias ?? "p-" + scopeKey(scope).slice(0, 20),
        expiresAt: saved.installationExpiresAt,
        state: "active",
      });
      const installationId = this.authority.installationCreated?.(binding);
      if (installationId) {
        binding.installationId = z.string().uuid().parse(installationId);
        binding.expiresAt = null;
      }
      this.db
        .prepare("UPDATE discord_binding_proofs SET consumed=1 WHERE id=?")
        .run(proof.proofId);
      this.db
        .prepare("INSERT INTO discord_bindings VALUES(?,?,?)")
        .run(binding.bindingId, scopeKey(scope), JSON.stringify(binding));
      this.db.exec("COMMIT");
      return binding;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private allBindings() {
    return (
      this.db.prepare("SELECT json FROM discord_bindings").all() as {
        json: string;
      }[]
    ).map((r) => Binding.parse(JSON.parse(r.json)));
  }
  bindings(scope: ProjectScope) {
    this.active(scope);
    return this.allBindings().filter(
      (b) => b.ownerId === scope.ownerId && b.projectId === scope.projectId,
    );
  }
  binding(scope: ProjectScope, id: string) {
    this.active(scope);
    const row = this.db
      .prepare("SELECT scope,json FROM discord_bindings WHERE id=?")
      .get(id) as { scope: string; json: string } | undefined;
    if (!row || row.scope !== scopeKey(scope))
      throw Error("Binding scope denied");
    const b = Binding.parse(JSON.parse(row.json)),
      identity = this.identity(scope, b.identityId);
    if (
      b.state !== "active" ||
      (b.expiresAt === null
        ? !b.installationId || this.authority.installationGranted?.(b) !== true
        : b.expiresAt <= this.now()) ||
      b.applicationId !== identity.applicationId ||
      b.credentialGeneration !== identity.credentialGeneration
    )
      throw Error("Binding revoked, expired or stale");
    return b;
  }
  bindingUsable(scope: ProjectScope, id: string) {
    try {
      this.binding(scope, id);
      return true;
    } catch {
      return false;
    }
  }
  private release(scope: ProjectScope) {
    const release = this.authority.releaseHash(projectScope(scope));
    if (!Hash.safeParse(release).success)
      throw Error("Active release required");
    return release!;
  }
  knownMessageSelector(
    identityId: string,
    generation: number,
    guildId: string,
    channelId: string,
    selector: string,
  ) {
    return this.allBindings().some(
      (b) =>
        b.identityId === identityId &&
        b.credentialGeneration === generation &&
        b.guildId === guildId &&
        b.channelIds.includes(channelId) &&
        b.selector === selector &&
        this.bindingUsable(b, b.bindingId),
    );
  }
  resolveMessage(
    identityId: string,
    generation: number,
    guildId: string,
    channelId: string,
    selector?: string,
  ) {
    const candidates = this.allBindings()
      .filter(
        (b) =>
          b.identityId === identityId &&
          b.credentialGeneration === generation &&
          b.guildId === guildId &&
          b.channelIds.includes(channelId) &&
          (selector ? b.selector === selector : b.defaultMessages),
      )
      .filter((b) => {
        try {
          this.binding(b, b.bindingId);
          return true;
        } catch {
          return false;
        }
      });
    if (candidates.length !== 1)
      throw Error("Message route ambiguous or unavailable");
    const b = candidates[0];
    return { binding: b, releaseHash: this.release(b) };
  }
  planCommands(
    scope: ProjectScope,
    bindingId: string,
    manifest: unknown,
    sourceHash: string,
  ) {
    const b = this.binding(scope, bindingId),
      parsed = CommandManifest.parse(manifest);
    if (
      this.release(scope) !== Hash.parse(sourceHash) ||
      hash(parsed) !==
        hash(
          CommandManifest.parse(
            this.authority.releaseManifest(projectScope(scope)),
          ),
        )
    )
      throw Error("Manifest differs from active release");
    const root = b.alias ?? "camel-" + scopeKey(scope).slice(0, 20),
      record: CommandRecord = {
        bindingId,
        topLevel: this.identity(scope, b.identityId).kind === "byob",
        root,
        manifest: parsed,
        sourceHash,
        digest: hash([
          b.applicationId,
          b.guildId,
          root,
          parsed,
          sourceHash,
          ...(this.identity(scope, b.identityId).kind === "byob"
            ? ["top-level"]
            : []),
        ]),
        phase: "planned",
      };
    const topLevel = record.topLevel;
    for (const other of this.allBindings()) {
      if (
        !topLevel ||
        other.bindingId === bindingId ||
        other.applicationId !== b.applicationId ||
        other.guildId !== b.guildId ||
        !this.bindingUsable(other, other.bindingId)
      )
        continue;
      const plan = this.commandRecord(other.bindingId);
      if (
        plan?.topLevel &&
        parsed.commands.some(
          (c) =>
            plan.manifest.commands.some((o) => o.name === c.name) ||
            Object.hasOwn(plan.commandIds ?? {}, c.name),
        )
      )
        throw Error("Top-level command namespace conflict");
    }
    let old = this.commandRecord(bindingId);
    let occupied = this.db
      .prepare(
        "SELECT binding FROM discord_commands WHERE application=? AND guild=? AND root=?",
      )
      .get(b.applicationId, b.guildId, root) as { binding: string } | undefined;
    if (occupied && occupied.binding !== bindingId) {
      const occupiedId = occupied.binding;
      const previous = this.allBindings().find(
        (b) => b.bindingId === occupiedId,
      );
      if (
        !previous ||
        scopeKey(previous) !== scopeKey(scope) ||
        this.bindingUsable(previous, previous.bindingId)
      )
        throw Error("Command namespace conflict");
      // A fresh authorized binding after renewal/rotation can keep only this
      // exact project's existing command ID, for the same application and guild.
      old = this.commandRecord(previous.bindingId);
    }
    if (!old && !occupied) {
      const previous = this.allBindings().filter(
        (other) =>
          scopeKey(other) === scopeKey(scope) &&
          other.applicationId === b.applicationId &&
          other.guildId === b.guildId &&
          !this.bindingUsable(other, other.bindingId) &&
          this.commandRecord(other.bindingId),
      );
      if (previous.length > 1) throw Error("Owned command renewal ambiguous");
      if (previous[0]) {
        old = this.commandRecord(previous[0].bindingId);
        occupied = { binding: previous[0].bindingId };
      }
    }
    // Manual planning is also fenced: uncertainty cannot be erased by replan,
    // renewal, a newer release or a process restart.
    if (old?.phase === "uncertain")
      throw Error("Owned command reconciliation required");
    record.ownedRoots = {
      ...old?.ownedRoots,
      ...(old?.commandId ? { [old.root]: old.commandId } : {}),
    };
    record.commandId = record.ownedRoots[root];
    record.commandIds = old?.commandIds;
    if (
      old?.bindingId === bindingId &&
      old.digest === record.digest &&
      old.phase === "ready"
    )
      return old;
    if (!old) this.bounded("discord_commands", 160);
    try {
      if (occupied && occupied.binding !== bindingId) {
        this.db
          .prepare(
            "UPDATE discord_commands SET binding=?,root=?,json=? WHERE binding=?",
          )
          .run(bindingId, root, JSON.stringify(record), occupied.binding);
        return record;
      }
      this.db
        .prepare(
          "INSERT INTO discord_commands VALUES(?,?,?,?,?) ON CONFLICT(binding) DO UPDATE SET application=excluded.application,guild=excluded.guild,root=excluded.root,json=excluded.json",
        )
        .run(
          bindingId,
          b.applicationId,
          b.guildId,
          root,
          JSON.stringify(record),
        );
    } catch {
      throw Error("Command namespace conflict");
    }
    return record;
  }
  commandRecord(bindingId: string) {
    const row = this.db
      .prepare(
        "SELECT application,guild,root,json FROM discord_commands WHERE binding=?",
      )
      .get(bindingId) as
      | { application: string; guild: string; root: string; json: string }
      | undefined;
    if (!row) return undefined;
    const r = z
      .object({
        bindingId: z.string().uuid(),
        root: z.union([BotAlias, z.string().regex(/^camel-[a-f0-9]{20}$/)]),
        manifest: CommandManifest,
        sourceHash: Hash,
        digest: Hash,
        commandId: Snowflake.optional(),
        topLevel: z.boolean().optional(),
        commandIds: z.record(Name, Snowflake).optional(),
        ownedRoots: z
          .record(
            z.string().regex(/^(?:[a-z][a-z0-9-]{1,23}|camel-[a-f0-9]{20})$/),
            Snowflake,
          )
          .optional(),
        phase: z.enum(["planned", "ready", "uncertain"]),
      })
      .strict()
      .parse(JSON.parse(row.json));
    const b = this.allBindings().find((b) => b.bindingId === bindingId);
    if (
      !b ||
      r.bindingId !== bindingId ||
      row.application !== b.applicationId ||
      row.guild !== b.guildId ||
      row.root !== r.root ||
      r.root !== (b.alias ?? "camel-" + scopeKey(b).slice(0, 20)) ||
      r.digest !==
        hash([
          b.applicationId,
          b.guildId,
          r.root,
          r.manifest,
          r.sourceHash,
          ...(r.topLevel ? ["top-level"] : []),
        ])
    )
      throw Error("Persisted command identity conflict");
    return r;
  }
  // One owned guild command per project. No bulk set/global overwrite interface.
  async registerCommands(
    scope: ProjectScope,
    bindingId: string,
    digest: string,
    registrar: (plan: {
      applicationId: string;
      guildId: string;
      root: string;
      commands: Command[];
      previousCommandId?: string;
      topLevel?: boolean;
      previousCommandIds?: Record<string, string>;
      ownedRoots?: Record<string, string>;
    }) => Promise<{ commandId?: string; commandIds?: Record<string, string> }>,
  ) {
    const b = this.binding(scope, bindingId),
      r = this.commandRecord(bindingId);
    if (
      !r ||
      r.digest !== digest ||
      r.phase !== "planned" ||
      this.release(scope) !== r.sourceHash
    )
      throw Error("Command registration plan denied");
    this.guard(scope, bindingId);
    r.phase = "uncertain";
    this.saveCommand(r);
    try {
      const result = await registrar({
        applicationId: b.applicationId,
        guildId: b.guildId,
        root: r.root,
        commands: r.manifest.commands,
        previousCommandId: r.commandId,
        topLevel: r.topLevel,
        previousCommandIds: r.commandIds,
        ownedRoots:
          r.ownedRoots ?? (r.commandId ? { [r.root]: r.commandId } : {}),
      });
      this.guard(scope, bindingId);
      const current = this.commandRecord(bindingId);
      if (
        !current ||
        current.digest !== digest ||
        this.release(scope) !== r.sourceHash
      )
        throw Error("Command registration changed");
      // Receipts/cleanup may have advanced the record after every external effect.
      Object.assign(r, current);
      if (r.topLevel) {
        r.commandIds = {
          ...r.commandIds,
          ...z.record(Name, Snowflake).parse(result.commandIds),
        };
        if (r.manifest.commands.some((c) => !r.commandIds?.[c.name]))
          throw Error("Missing owned command ID");
      } else if (r.manifest.commands.length)
        r.commandId = Snowflake.parse(result.commandId);
      else delete r.commandId;
      r.phase = "ready";
      this.saveCommand(r);
      return r;
    } catch {
      throw Error("Command registration uncertain; reconcile owned command");
    }
  }
  recordTopLevelCommandId(
    scope: ProjectScope,
    bindingId: string,
    digest: string,
    name: string,
    id: string,
  ) {
    const r = this.receiptRecord(scope, bindingId, digest);
    if (!r.topLevel || !r.manifest.commands.some((c) => c.name === name))
      throw Error("Owned command receipt denied");
    r.commandIds = { ...r.commandIds, [Name.parse(name)]: Snowflake.parse(id) };
    this.saveCommand(r);
  }
  // External settlement must survive revocation/release changes. Ownership,
  // plan and uncertain phase remain mandatory; it never authorizes another effect.
  private receiptRecord(
    scope: ProjectScope,
    bindingId: string,
    digest: string,
  ) {
    const row = this.db
      .prepare("SELECT scope FROM discord_bindings WHERE id=?")
      .get(bindingId) as { scope: string } | undefined;
    const r = this.commandRecord(bindingId);
    if (
      row?.scope !== scopeKey(ProjectScope.parse(scope)) ||
      !r ||
      r.phase !== "uncertain" ||
      r.digest !== digest
    )
      throw Error("Owned command receipt denied");
    return r;
  }
  recordRootCommandId(
    scope: ProjectScope,
    bindingId: string,
    digest: string,
    id: string,
  ) {
    const r = this.receiptRecord(scope, bindingId, digest);
    if (r.topLevel || !r.manifest.commands.length)
      throw Error("Owned root receipt denied");
    r.commandId = Snowflake.parse(id);
    r.ownedRoots = { ...r.ownedRoots, [r.root]: r.commandId };
    this.saveCommand(r);
  }
  recordCommandDeletion(
    scope: ProjectScope,
    bindingId: string,
    digest: string,
    name: string,
    id: string,
    topLevel: boolean,
  ) {
    const r = this.receiptRecord(scope, bindingId, digest);
    const ids = topLevel ? r.commandIds : r.ownedRoots;
    if (
      !ids ||
      ids[name] !== id ||
      (topLevel
        ? r.manifest.commands.some((c) => c.name === name)
        : r.manifest.commands.length && r.root === name)
    )
      throw Error("Owned deletion receipt denied");
    delete ids[name];
    if (!topLevel && r.commandId === id) delete r.commandId;
    this.saveCommand(r);
  }
  async assertCommandMutation(
    scope: ProjectScope,
    bindingId: string,
    releaseHash: string,
  ) {
    const b = this.guard(scope, bindingId, releaseHash);
    this.authority.assertCommandApproval?.(projectScope(scope), b);
    await this.assertInstallation(scope, bindingId, releaseHash);
    this.authority.assertCommandApproval?.(projectScope(scope), b);
  }
  async assertInstallation(
    scope: ProjectScope,
    bindingId: string,
    releaseHash?: string,
  ) {
    const b = this.guard(scope, bindingId, releaseHash);
    const identity = this.identity(scope, b.identityId);
    for (const channelId of b.channelIds) {
      const permissions = await this.authority.channelPermissions(
        identity,
        b.guildId,
        channelId,
      );
      this.guard(scope, bindingId, releaseHash);
      if (
        !hasPermissions(
          permissions,
          DiscordPermissions.view | DiscordPermissions.send,
        )
      )
        throw Error("Command installation permissions denied");
    }
  }
  private saveCommand(r: CommandRecord) {
    this.db
      .prepare("UPDATE discord_commands SET json=? WHERE binding=?")
      .run(JSON.stringify(r), r.bindingId);
  }
  resolveCommand(input: {
    identityId: string;
    credentialGeneration: number;
    applicationId: string;
    guildId: string;
    channelId: string;
    commandId: string;
    root: string;
    command: string;
    arguments: unknown;
    memberPermissions: string;
    installationGuildId: string;
  }) {
    if (
      input.installationGuildId !== input.guildId ||
      !hasPermissions(input.memberPermissions, DiscordPermissions.useCommands)
    )
      throw Error("Command installation/member permissions denied");
    let row = this.db
      .prepare(
        "SELECT binding,json FROM discord_commands WHERE application=? AND guild=? AND root=?",
      )
      .get(input.applicationId, input.guildId, input.root) as
      { binding: string; json: string } | undefined;
    if (row && this.commandRecord(row.binding)?.topLevel) row = undefined;
    if (!row) {
      const matches = (
        this.db
          .prepare(
            "SELECT binding,json FROM discord_commands WHERE application=? AND guild=?",
          )
          .all(input.applicationId, input.guildId) as {
          binding: string;
          json: string;
        }[]
      ).filter((candidate) => {
        const plan = this.commandRecord(candidate.binding);
        return (
          plan?.topLevel && plan.commandIds?.[input.root] === input.commandId
        );
      });
      if (matches.length === 1) row = matches[0];
    }
    if (!row) throw Error("Command route unavailable");
    const r = this.commandRecord(row.binding)!,
      raw = this.allBindings().find((b) => b.bindingId === row.binding);
    if (!raw) throw Error("Command binding unavailable");
    const b = this.binding(raw, raw.bindingId),
      command = r.manifest.commands.find((c) => c.name === input.command);
    if (
      !command ||
      r.phase !== "ready" ||
      (r.topLevel
        ? r.commandIds?.[input.command] !== input.commandId ||
          input.root !== input.command
        : r.commandId !== input.commandId) ||
      b.identityId !== input.identityId ||
      b.credentialGeneration !== input.credentialGeneration ||
      !b.channelIds.includes(input.channelId) ||
      this.release(b) !== r.sourceHash ||
      !hasPermissions(
        input.memberPermissions,
        BigInt(command.memberPermissions),
      )
    )
      throw Error("Command route/permission denied");
    return {
      binding: b,
      command,
      arguments: commandArguments(command, input.arguments),
      releaseHash: r.sourceHash,
    };
  }
  private support(identity: RoutingIdentity) {
    return this.authority.eventSupport?.(identity) ?? unavailableEventSupport;
  }
  eventCapabilities(scope: ProjectScope & { identityId: string }) {
    try {
      const identity = this.identity(scope, scope.identityId);
      return eventCapabilityStatus(identity, this.support(identity));
    } catch {
      return unavailableEventCapabilityView;
    }
  }
  resolveSubscribed(
    identityId: string,
    generation: number,
    kind: keyof EventSubscriptions,
    guildId?: string,
    channelId?: string,
  ) {
    const candidates = this.allBindings()
      .filter(
        (b) =>
          b.identityId === identityId &&
          b.credentialGeneration === generation &&
          b.events[kind] &&
          (!guildId || b.guildId === guildId) &&
          (!channelId || b.channelIds.includes(channelId)),
      )
      .filter(
        (b) =>
          this.bindingUsable(b, b.bindingId) &&
          this.eventCapabilities(b)[kind].available,
      );
    // Only member joins fan out. Messages, DMs and reactions never guess a tenant.
    if (kind !== "memberJoins" && candidates.length !== 1)
      throw Error("Subscribed event route ambiguous or unavailable");
    return candidates.map((binding) => ({
      binding,
      releaseHash: this.release(binding),
    }));
  }
  createButtons(
    scope: ProjectScope,
    event: CapabilityEvent,
    buttons: { key: string; label: string }[],
  ) {
    const b = this.assertEvent(scope, event);
    const binding = this.binding(scope, b.bindingId);
    if (!binding.events.buttons || event.kind === "discord.dm")
      throw Error("Buttons unavailable");
    this.db
      .prepare(
        "DELETE FROM discord_components WHERE json_extract(json,'$.expiresAt')<=?",
      )
      .run(this.now());
    const count = Number(
      this.db.prepare("SELECT count(*) n FROM discord_components").get()!.n,
    );
    if (count + buttons.length > 10000) throw Error("Button receipt quota");
    return buttons.map((button) => {
      const id = "camel:" + randomUUID();
      this.db.prepare("INSERT INTO discord_components VALUES(?,?)").run(
        id,
        JSON.stringify({
          ...scope,
          bindingId: event.bindingId,
          releaseHash: event.releaseHash,
          authorId: event.authorId,
          channelId: event.channelId,
          guildId: event.guildId,
          button: Name.parse(button.key),
          expiresAt: this.now() + 15 * 60000,
        }),
      );
      return { customId: id, label: button.label };
    });
  }
  resolveButton(
    identityId: string,
    generation: number,
    guildId: string,
    channelId: string,
    authorId: string,
    componentId: string,
  ) {
    const row = this.db
      .prepare("SELECT json FROM discord_components WHERE id=?")
      .get(componentId) as { json: string } | undefined;
    if (!row) throw Error("Button unavailable");
    const c = JSON.parse(row.json),
      b = this.guard(c, c.bindingId, c.releaseHash);
    if (
      c.expiresAt <= this.now() ||
      c.authorId !== authorId ||
      c.channelId !== channelId ||
      c.guildId !== guildId ||
      b.identityId !== identityId ||
      b.credentialGeneration !== generation ||
      b.guildId !== guildId ||
      !b.channelIds.includes(channelId) ||
      !b.events.buttons
    )
      throw Error("Button capability denied");
    return {
      binding: b,
      releaseHash: c.releaseHash as string,
      button: Name.parse(c.button),
    };
  }
  guard(scope: ProjectScope, bindingId: string, releaseHash?: string) {
    const b = this.binding(scope, bindingId);
    if (releaseHash !== undefined && this.release(scope) !== releaseHash)
      throw Error("Release changed");
    return b;
  }
  assertEvent(scope: ProjectScope, input: unknown) {
    const event = CapabilityEvent.parse(input),
      b = this.guard(scope, event.bindingId, event.releaseHash);
    if (
      event.identityId !== b.identityId ||
      event.applicationId !== b.applicationId ||
      event.credentialGeneration !== b.credentialGeneration ||
      event.guildId !== b.guildId ||
      (event.kind !== "discord.dm" && !b.channelIds.includes(event.channelId))
    )
      throw Error("Event binding denied");
    const subscriptions = b.events;
    const kind =
      event.kind === "discord.button"
        ? "buttons"
        : event.kind === "discord.member-join"
          ? "memberJoins"
          : event.kind === "discord.dm"
            ? "directMessages"
            : event.kind === "discord.reaction"
              ? "reactions"
              : event.kind === "discord.message" && !event.mentioned
                ? "nonMentionMessages"
                : undefined;
    if (kind) {
      if (!subscriptions[kind] || !this.eventCapabilities(b)[kind].available)
        throw Error("Event subscription/capability denied");
    }
    if (event.kind === "discord.button") {
      const component = this.resolveButton(
        event.identityId,
        event.credentialGeneration,
        event.guildId,
        event.channelId,
        event.authorId,
        event.componentId,
      );
      if (
        component.binding.bindingId !== b.bindingId ||
        component.button !== event.button
      )
        throw Error("Button binding denied");
    }
    if (event.kind === "discord.command") {
      const r = this.commandRecord(b.bindingId),
        c = r?.manifest.commands.find((c) => c.name === event.command);
      if (!r || !c || r.phase !== "ready" || r.sourceHash !== event.releaseHash)
        throw Error("Command capability unavailable");
      commandArguments(c, event.arguments);
    }
    return event;
  }
  commandEphemeral(scope: ProjectScope, event: CapabilityEvent) {
    this.assertEvent(scope, event);
    return event.kind === "discord.command"
      ? this.commandRecord(event.bindingId)!.manifest.commands.find(
          (c) => c.name === event.command,
        )!.ephemeral
      : event.kind === "discord.button";
  }
  async checkDelivery(
    scope: ProjectScope,
    event: CapabilityEvent,
    embeds: boolean,
  ) {
    this.assertEvent(scope, event);
    if (event.kind === "discord.dm") return;
    const identity = this.identity(scope, event.identityId),
      permissions = await this.authority.channelPermissions(
        identity,
        event.guildId,
        event.channelId,
      );
    if (
      !hasPermissions(
        permissions,
        DiscordPermissions.view |
          DiscordPermissions.send |
          (embeds ? DiscordPermissions.embed : 0n),
      )
    )
      throw Error("Response permissions denied");
    this.assertEvent(scope, event); // Fence deletion/rotation while the read was pending.
  }
  rate(scope: ProjectScope, kind: "events" | "effects") {
    this.active(scope);
    const key = scopeKey(scope) + ":" + kind,
      window = Math.floor(this.now() / 60000);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM discord_rate_limits WHERE window<?")
        .run(window - 1);
      const row = this.db
        .prepare(
          "SELECT count FROM discord_rate_limits WHERE scope=? AND window=?",
        )
        .get(key, window) as { count: number } | undefined;
      if (row && row.count >= (kind === "events" ? 20 : 30))
        throw Error("Discord project rate limit");
      this.db
        .prepare(
          "INSERT INTO discord_rate_limits VALUES(?,?,1) ON CONFLICT(scope,window) DO UPDATE SET count=count+1",
        )
        .run(key, window);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  revokeBinding(scope: ProjectScope, id: string) {
    this.active(scope);
    const b = this.allBindings().find(
      (b) =>
        b.bindingId === id &&
        b.ownerId === scope.ownerId &&
        b.projectId === scope.projectId,
    );
    if (!b) throw Error("Binding scope denied");
    this.authority.installationRevoked?.(b);
    b.state = "revoked";
    this.db
      .prepare("UPDATE discord_bindings SET json=? WHERE id=?")
      .run(JSON.stringify(b), id);
  }
  fenceProject(scope: ProjectScope) {
    ProjectScope.parse(scope);
    this.db
      .prepare("INSERT OR IGNORE INTO discord_project_fences VALUES(?)")
      .run(scopeKey(scope));
    this.authority.installationFenced?.(scope);
    // Preserve routing/command records for owned-command cleanup and audit.
  }
}
