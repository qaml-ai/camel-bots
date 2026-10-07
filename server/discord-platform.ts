import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Store } from "./store.ts";
import { ByobIdentityStore } from "./byob-store.ts";
import { ByobCredentialVault, type SecretBackend } from "./byob-vault.ts";
import {
  ByobIdentityService,
  type ByobContext,
  type IdentityRuntime,
  type IdentityRuntimeIdentity,
} from "./byob-service.ts";
import type { ByobProvider } from "./byob-provider.ts";
import {
  projectDiscordProfiles,
  type ListDiscordProfiles,
} from "./byob-profile-metadata.ts";
import { registerByobRoutes } from "./byob-routes.ts";
import {
  registerDiscordBindingRoutes,
  type DiscordBindingBridge,
} from "./discord-binding-routes.ts";
import {
  ProjectScope,
  BotAlias,
  EventSubscriptions,
  RoutingIdentity,
  routingIdentity,
} from "./discord-capabilities.ts";

// Trusted adapters are deliberately injected. This factory never opens a runner
// registry, generates/loads a key, starts a Gateway, or creates a token bridge.
export interface DiscordPlatformDependencies {
  secretBackend: SecretBackend;
  provider: ByobProvider;
  runtime: IdentityRuntime;
  bindings: DiscordBindingBridge;
  // Establish the signed-in human's current authority, not just bot membership.
  authorizeInstallation(
    context: ByobContext,
    guildId: string,
    channelId: string,
  ): Promise<void>;
  managedIdentity?: () => RoutingIdentity;
  reservedApplicationIds: readonly string[];
}
export function createDiscordPlatform(
  store: Store,
  dependencies?: Partial<DiscordPlatformDependencies>,
  managedApplicationId?: string,
) {
  const byobEnabled = Boolean(
    dependencies?.secretBackend &&
    dependencies.provider &&
    dependencies.runtime &&
    dependencies.bindings &&
    dependencies.authorizeInstallation &&
    dependencies.reservedApplicationIds,
  );
  const bindingsEnabled = Boolean(
    dependencies?.bindings &&
    dependencies.authorizeInstallation &&
    (byobEnabled || dependencies.managedIdentity),
  );
  const features = {
    byob: byobEnabled,
    bindings: bindingsEnabled,
    managedIdentity: bindingsEnabled && Boolean(dependencies?.managedIdentity),
  };
  const assertProject = (ownerId: string, projectId: string) => {
    ProjectScope.parse({ ownerId, projectId });
    store.assertActive({ owner: ownerId, id: projectId });
  };
  if (!bindingsEnabled)
    return {
      features,
      listDiscordProfiles: undefined,
      close: async () => {},
      reconcile: async () => {},
      revokeProject: async (_scope: ProjectScope) => ({
        cleanupPending: false,
      }),
      cleanupPending: (_scope: ProjectScope) => false,
      register: (_app: FastifyInstance, _auth: PlatformAuth) => {},
    };
  const deps = dependencies as DiscordPlatformDependencies;
  const identities = new ByobIdentityStore(store.db);
  const reserved = new Set([
    ...(deps.reservedApplicationIds ?? []),
    ...(managedApplicationId ? [managedApplicationId] : []),
  ]);
  // A managed application can never be claimed as BYOB, even when launch is off.
  if (deps.managedIdentity) {
    const managed = RoutingIdentity.parse(deps.managedIdentity());
    if (
      managed.kind !== "managed" ||
      (managedApplicationId && managed.applicationId !== managedApplicationId)
    )
      throw Error("Managed identity configuration differs");
    reserved.add(managed.applicationId);
  }
  const service = byobEnabled
    ? new ByobIdentityService(
        identities,
        new ByobCredentialVault(store.db, deps.secretBackend),
        deps.provider,
        deps.runtime,
        {
          assertProject,
          authorizeInstallation: deps.authorizeInstallation,
          applicationAvailable: (id) => !reserved.has(id),
        },
      )
    : undefined;
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS discord_project_identities(project TEXT PRIMARY KEY,owner TEXT NOT NULL,identity TEXT NOT NULL,kind TEXT NOT NULL); CREATE TABLE IF NOT EXISTS discord_project_cleanup(project TEXT PRIMARY KEY,owner TEXT NOT NULL,pending INTEGER NOT NULL)",
  );
  function selection(scope: ProjectScope) {
    assertProject(scope.ownerId, scope.projectId);
    return store.db
      .prepare(
        "SELECT identity,kind FROM discord_project_identities WHERE project=? AND owner=?",
      )
      .get(scope.projectId, scope.ownerId) as
      { identity: string; kind: "managed" | "byob" } | undefined;
  }
  function projectIdentity(scope: ProjectScope): RoutingIdentity {
    const selected = selection(scope);
    if (!selected) throw Error("Select a Discord identity first");
    if (selected.kind === "byob") {
      if (!service) throw Error("Private identities unavailable");
      return routingIdentity(
        service.getAuthorizedIdentity(scope, selected.identity),
      );
    }
    const identity = RoutingIdentity.parse(deps.managedIdentity?.());
    if (
      identity.kind !== "managed" ||
      identity.identityId !== selected.identity ||
      identity.status !== "ready" ||
      !reserved.has(identity.applicationId)
    )
      throw Error("Managed identity unavailable");
    return identity;
  }
  const projectFences = new Map<string, Promise<{ cleanupPending: boolean }>>();
  const listDiscordProfiles: ListDiscordProfiles | undefined = service
    ? async (scope) => {
        ProjectScope.parse(scope);
        assertProject(scope.ownerId, scope.projectId);
        const profiles = await service.list(scope);
        assertProject(scope.ownerId, scope.projectId);
        return projectDiscordProfiles(profiles);
      }
    : undefined;
  function cleanupPending(scope: ProjectScope) {
    const row = store.db
      .prepare(
        "SELECT pending FROM discord_project_cleanup WHERE project=? AND owner=?",
      )
      .get(scope.projectId, scope.ownerId) as { pending: number } | undefined;
    return Boolean(row?.pending);
  }
  let identityCleanup: Promise<number> | undefined;
  function reconcileIdentity() {
    return (identityCleanup ??= Promise.resolve()
      .then(() => service?.reconcile())
      .then((result) => result?.cleanupPending ?? 0)
      .catch(() => 1)
      .finally(() => {
        identityCleanup = undefined;
      }));
    // Retained vault/identity ledgers are retried; no diagnostics escape.
  }
  async function reconcile() {
    const identityCleanupPending = await reconcileIdentity();
    let projectCleanupPending = 0;
    // Independent serial retries: one failing project cannot block later fences.
    for (const deleted of store.deletions()) {
      try {
        if (
          (
            await revokeProject({
              ownerId: deleted.owner,
              projectId: deleted.id,
            })
          ).cleanupPending
        )
          projectCleanupPending++;
      } catch {
        projectCleanupPending++;
      }
    }
    return { identityCleanupPending, projectCleanupPending };
  }
  async function revokeProject(
    scope: ProjectScope,
  ): Promise<{ cleanupPending: boolean }> {
    // Called only after the durable control tombstone; never revoke a reusable
    // account identity or stop its shared runtime when one project is removed.
    if (!store.deletion(scope.projectId, scope.ownerId))
      throw Error("Project deletion fence required");
    store.db
      .prepare(
        "DELETE FROM discord_project_identities WHERE project=? AND owner=?",
      )
      .run(scope.projectId, scope.ownerId);
    const saved = store.db
      .prepare(
        "SELECT pending FROM discord_project_cleanup WHERE project=? AND owner=?",
      )
      .get(scope.projectId, scope.ownerId) as { pending: number } | undefined;
    if (saved?.pending === 0) return { cleanupPending: false };
    store.db
      .prepare("INSERT OR IGNORE INTO discord_project_cleanup VALUES(?,?,1)")
      .run(scope.projectId, scope.ownerId);
    const existing = projectFences.get(scope.projectId);
    if (existing) return existing;
    const attempt = (async () => {
      try {
        await Promise.resolve().then(() => deps.bindings.fenceProject(scope));
        store.db
          .prepare(
            "UPDATE discord_project_cleanup SET pending=0 WHERE project=? AND owner=?",
          )
          .run(scope.projectId, scope.ownerId);
        return { cleanupPending: false };
      } catch {
        return { cleanupPending: true };
      } finally {
        projectFences.delete(scope.projectId);
      }
    })();
    projectFences.set(scope.projectId, attempt);
    return attempt;
  }
  return {
    features,
    byob: service,
    listDiscordProfiles,
    projectIdentity,
    // Identity-level guard for a shared runtime: deleting a single project must
    // not invalidate another project's same account-owned credential lease.
    identityCurrent(lease: IdentityRuntimeIdentity) {
      if (lease.kind === "managed") {
        try {
          const managed = RoutingIdentity.parse(deps.managedIdentity?.());
          return (
            managed.kind === "managed" &&
            managed.status === "ready" &&
            reserved.has(managed.applicationId) &&
            managed.identityId === lease.identityId &&
            managed.applicationId === lease.applicationId &&
            managed.botUserId === lease.botUserId &&
            managed.credentialGeneration === lease.credentialGeneration
          );
        } catch {
          return false;
        }
      }
      if (!service) return false;
      const row = store.db
        .prepare("SELECT owner FROM byob_identities WHERE id=?")
        .get(lease.identityId) as { owner: string } | undefined;
      if (!row) return false;
      try {
        const id = identities.get(row.owner, lease.identityId);
        return (
          id.kind === lease.kind &&
          id.botUserId === lease.botUserId &&
          identities.isCurrent({ ...lease, ownerId: row.owner })
        );
      } catch {
        return false;
      }
    },
    reconcile,
    revokeProject,
    cleanupPending,
    close: reconcileIdentity,
    register(app: FastifyInstance, auth: PlatformAuth) {
      const origin = new URL(auth.origin);
      if (
        origin.origin !== auth.origin ||
        (origin.protocol !== "https:" &&
          !(
            auth.fixture &&
            origin.protocol === "http:" &&
            origin.hostname === "127.0.0.1"
          ))
      )
        throw Error("Discord connections require an exact HTTPS origin");
      if (service) registerByobRoutes(app, { service, ...auth });
      const root = "/api/bots/:projectId/discord-identity";
      const scope = (request: FastifyRequest, mutation = false) => {
        const session = auth.authorize(request, mutation);
        const { projectId } = z
          .object({ projectId: z.string().uuid() })
          .strict()
          .parse(request.params);
        const result = { ownerId: session.owner, projectId };
        assertProject(result.ownerId, projectId);
        return result;
      };
      const assertMutation = (request: FastifyRequest) => {
        const session = auth.authorize(request, true);
        if (
          request.headers.origin !== auth.origin ||
          request.headers["x-csrf-token"] !== session.csrf ||
          (request.headers["sec-fetch-site"] &&
            !["same-origin", "none"].includes(
              String(request.headers["sec-fetch-site"]),
            ))
        )
          throw Object.assign(Error("Invalid request origin or session"), {
            statusCode: 403,
          });
      };
      app.get(root, async (request) => {
        const s = scope(request);
        const selected = selection(s);
        let current: RoutingIdentity | null = null;
        try {
          current = projectIdentity(s);
        } catch {}
        const managed = deps.managedIdentity
          ? RoutingIdentity.parse(deps.managedIdentity())
          : null;
        return {
          selectedIdentityId: selected?.identity ?? null,
          identity: current,
          managedIdentity:
            managed?.kind === "managed" && reserved.has(managed.applicationId)
              ? managed
              : null,
        };
      });
      app.post(root, async (request) => {
        assertMutation(request);
        const s = scope(request, true);
        const { identityId } = z
          .object({ identityId: z.string().uuid() })
          .strict()
          .parse(request.body);
        let identity: RoutingIdentity;
        const managed = deps.managedIdentity
          ? RoutingIdentity.parse(deps.managedIdentity())
          : null;
        if (
          managed?.identityId === identityId &&
          managed.kind === "managed" &&
          managed.status === "ready" &&
          reserved.has(managed.applicationId)
        )
          identity = managed;
        else {
          if (!service) throw Error("Private identities unavailable");
          identity = routingIdentity(
            service.getAuthorizedIdentity(s, identityId),
          );
        }
        // A selection change fences old routes through the runner's identity
        // authority; the bridge must validate this selection for every effect.
        store.db
          .prepare(
            "INSERT INTO discord_project_identities VALUES(?,?,?,?) ON CONFLICT(project) DO UPDATE SET identity=excluded.identity,kind=excluded.kind WHERE owner=excluded.owner",
          )
          .run(s.projectId, s.ownerId, identity.identityId, identity.kind);
        return { selectedIdentityId: identity.identityId, identity };
      });
      registerDiscordBindingRoutes(app, {
        routing: {
          bindings: (s) => deps.bindings.bindings(s),
          eventCapabilities: deps.bindings.eventCapabilities?.bind(
            deps.bindings,
          ),
          bindingUsable: (s, id) => deps.bindings.bindingUsable(s, id),
          commandRecord: (id) => deps.bindings.commandRecord(id),
          revokeBinding: (s, id) => deps.bindings.revokeBinding(s, id),
          fenceProject: (s) => deps.bindings.fenceProject(s),
          async issueBindingProof(s, input) {
            const selected = z
              .object({
                identityId: z.string().uuid(),
                guildId: z.string().regex(/^\d{17,20}$/),
                channelIds: z
                  .array(z.string().regex(/^\d{17,20}$/))
                  .min(1)
                  .max(16),
                defaultMessages: z.boolean(),
                alias: BotAlias.optional(),
                events: EventSubscriptions.optional(),
              })
              .strict()
              .parse(input);
            const before = projectIdentity(s);
            if (before.identityId !== selected.identityId)
              throw Error("Identity differs");
            for (const channel of selected.channelIds)
              await deps.authorizeInstallation(s, selected.guildId, channel);
            const after = projectIdentity(s);
            if (
              after.identityId !== before.identityId ||
              after.credentialGeneration !== before.credentialGeneration
            )
              throw Error("Identity changed");
            const proof = await deps.bindings.issueBindingProof(s, selected);
            const current = projectIdentity(s);
            if (
              current.identityId !== before.identityId ||
              current.credentialGeneration !== before.credentialGeneration
            )
              throw Error("Identity changed");
            return proof;
          },
          async bind(s, input) {
            const identity = projectIdentity(s);
            const binding = await deps.bindings.bind(s, input);
            const current = projectIdentity(s);
            if (
              binding.identityId !== current.identityId ||
              binding.credentialGeneration !== current.credentialGeneration ||
              identity.identityId !== current.identityId ||
              identity.credentialGeneration !== current.credentialGeneration
            ) {
              await deps.bindings.revokeBinding(s, binding.bindingId);
              throw Error("Identity changed");
            }
            return binding;
          },
        },
        authorize: async (request, id) => {
          const s = auth.authorize(request, false);
          assertProject(s.owner, id);
          return { ownerId: s.owner, projectId: id };
        },
        assertMutation,
        projectIdentity,
      });
    },
  };
}
interface PlatformAuth {
  origin: string;
  fixture?: boolean;
  authorize(
    request: FastifyRequest,
    mutation: boolean,
  ): { owner: string; csrf: string };
}
