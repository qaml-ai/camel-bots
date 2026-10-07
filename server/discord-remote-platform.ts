import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Store } from "./store.ts";
import type { ByobContext } from "./byob-service.ts";
import { ByobProfileResult } from "./byob-profile.ts";
import {
  projectDiscordProfiles,
  type ListDiscordProfiles,
} from "./byob-profile-metadata.ts";
import { registerByobRoutes, type ByobRouteService } from "./byob-routes.ts";
import {
  ProjectScope,
  BotAlias,
  EventSubscriptions,
  Name,
  Snowflake,
  RoutingIdentity,
  CommandManifest,
} from "./discord-capabilities.ts";
import {
  assertPublicDiscordResult,
  type DiscordPlatformEndpoint,
} from "./discord-platform-rpc.ts";
import {
  GuildSelection,
  type GuildAuthorizationChallenge,
} from "./discord-guild-authorization.ts";

import { EventCapabilityView } from "./discord-event-support.ts";

const PublicIdentity = RoutingIdentity.extend({
  displayName: z.string().min(1).max(100),
  applicationName: z.string().min(1).max(100),
  avatarUrl: z
    .string()
    .regex(
      /^https:\/\/cdn\.discordapp\.com\/avatars\/[0-9]{17,20}\/[A-Za-z0-9_.-]+(?:\?size=\d+)?$/,
    )
    .nullable(),
}).strict();
const Features = z
  .object({
    byob: z.boolean(),
    bindings: z.boolean(),
    managedIdentity: z.boolean(),
    commands: z.boolean(),
  })
  .strict();
const Selection = z
  .object({
    selectedIdentityId: z.string().uuid().nullable(),
    identity: RoutingIdentity.nullable(),
    managedIdentity: RoutingIdentity.nullable(),
  })
  .strict();
const BindingView = z
  .object({
    bindingId: z.string().uuid(),
    guildId: z.string().regex(/^\d{17,20}$/),
    channelIds: z.array(z.string().regex(/^\d{17,20}$/)).max(16),
    selector: z.string().max(60),
    defaultMessages: z.boolean(),
    alias: BotAlias.optional(),
    events: EventSubscriptions.optional(),
    capabilities: EventCapabilityView.optional(),
    topLevelCommands: z.array(Name).max(8).optional(),
    expiresAt: z.number().int().positive().nullable(),
    state: z.enum(["active", "revoked"]),
    usable: z.boolean().optional(),
    commandRoot: z.string().max(32).optional(),
  })
  .strict();
const Proof = z
  .object({
    proofId: z.string().uuid(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
const CommandPlan = z
  .object({
    bindingId: z.string().uuid(),
    root: z.union([BotAlias, z.string().regex(/^camel-[a-f0-9]{20}$/)]),
    manifest: CommandManifest,
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    phase: z.enum(["planned", "ready", "uncertain"]),
    topLevel: z.boolean().optional(),
    commandIds: z.record(Name, Snowflake).optional(),
    ownedRoots: z
      .record(
        z.string().regex(/^(?:[a-z][a-z0-9-]{1,23}|camel-[a-f0-9]{20})$/),
        Snowflake,
      )
      .optional(),
    commandId: z
      .string()
      .regex(/^\d{17,20}$/)
      .optional(),
  })
  .strict();
export interface DiscordRemoteDependencies {
  endpoint: DiscordPlatformEndpoint;
  guildAuthorization: boolean;
  approval?: { managed: boolean; byob: boolean; commands: boolean };
}
// The web owns sessions/OAuth proofs only. Identity, selection, encrypted vault,
// registry, Gateway and commands remain exclusively in the root-owned broker.
export async function createDiscordRemotePlatform(
  store: Store,
  deps: DiscordRemoteDependencies,
) {
  let available = {
    byob: false,
    bindings: false,
    managedIdentity: false,
    commands: false,
  };
  try {
    available = Features.parse(
      await deps.endpoint.call({ method: "features" }),
    );
  } catch {}
  if (
    deps.approval &&
    ((available.byob && !deps.approval.byob) ||
      (available.commands && !deps.approval.commands) ||
      (available.managedIdentity && !deps.approval.managed))
  )
    available = {
      byob: false,
      bindings: false,
      managedIdentity: false,
      commands: false,
    };
  const features = {
    ...available,
    byob: available.byob && (deps.approval?.byob ?? true),
    bindings: available.bindings && deps.guildAuthorization,
    managedIdentity:
      available.managedIdentity &&
      deps.guildAuthorization &&
      (deps.approval?.managed ?? true),
    commands:
      available.commands &&
      available.bindings &&
      deps.guildAuthorization &&
      (deps.approval?.commands ?? true),
    guildAuthorization: deps.guildAuthorization && available.bindings,
  };
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS discord_project_cleanup(project TEXT PRIMARY KEY,owner TEXT NOT NULL,pending INTEGER NOT NULL)",
  );
  function cleanupPending(scope: ByobContext) {
    const row = store.db
      .prepare(
        "SELECT pending FROM discord_project_cleanup WHERE project=? AND owner=?",
      )
      .get(scope.projectId, scope.ownerId) as { pending: number } | undefined;
    return Boolean(row?.pending);
  }
  const inFlight = new Map<string, Promise<{ cleanupPending: boolean }>>();
  function assertProject(scope: ByobContext) {
    ProjectScope.parse(scope);
    store.assertActive({ owner: scope.ownerId, id: scope.projectId });
  }
  async function call(
    scope: ByobContext,
    method: Parameters<DiscordPlatformEndpoint["call"]>[0]["method"],
    payload?: unknown,
    active = true,
  ) {
    if (active) assertProject(scope);
    try {
      const response = await deps.endpoint.call({ method, scope, payload });
      assertPublicDiscordResult(response);
      if (active) assertProject(scope);
      return response;
    } catch {
      throw Error(
        "Discord connection request could not be completed. Refresh and retry.",
      );
    }
  }
  async function selection(scope: ByobContext) {
    return Selection.parse(await call(scope, "selection.get"));
  }
  const service: ByobRouteService = {
    async profile(scope, identityId, input) {
      return ByobProfileResult.parse(
        await call(scope, "identity.profile", { identityId, input }),
      );
    },
    async list(scope) {
      return z
        .object({ identities: z.array(PublicIdentity).max(10) })
        .strict()
        .parse(await call(scope, "identity.list")).identities;
    },
    async connect(scope, input) {
      return PublicIdentity.parse(await call(scope, "identity.connect", input));
    },
    async rotate(scope, id, input) {
      return PublicIdentity.parse(
        await call(scope, "identity.rotate", { identityId: id, ...input }),
      );
    },
    async disconnect(scope, id, remove = false) {
      return z
        .object({
          identityId: z.string().uuid(),
          status: z.literal("revoked"),
          credentialGeneration: z.number().int().positive(),
          deleted: z.boolean(),
          transportStopPending: z.boolean(),
          cleanupPending: z.number().int().nonnegative(),
        })
        .strict()
        .parse(
          await call(scope, "identity.disconnect", { identityId: id, remove }),
        );
    },
    async readiness(scope, identityId, guildId, channelId) {
      const result = z
        .object({
          status: z.enum([
            "ready",
            "revoked",
            "needs-install",
            "needs-permissions",
            "unavailable",
          ]),
          gatewayReady: z.boolean(),
          installUrl: z.string().url().optional(),
        })
        .parse(
          await call(scope, "identity.readiness", {
            identityId,
            guildId,
            channelId,
          }),
        );
      if (result.installUrl) {
        const url = new URL(result.installUrl);
        if (
          url.origin !== "https://discord.com" ||
          url.pathname !== "/oauth2/authorize" ||
          url.username ||
          url.password ||
          url.hash
        )
          throw Error("Invalid installation URL");
      }
      return result;
    },
  };
  async function revokeProject(scope: ByobContext) {
    if (!store.deletion(scope.projectId, scope.ownerId))
      throw Error("Project deletion fence required");
    const saved = store.db
      .prepare(
        "SELECT pending FROM discord_project_cleanup WHERE project=? AND owner=?",
      )
      .get(scope.projectId, scope.ownerId) as { pending: number } | undefined;
    if (saved?.pending === 0) return { cleanupPending: false };
    store.db
      .prepare("INSERT OR IGNORE INTO discord_project_cleanup VALUES(?,?,1)")
      .run(scope.projectId, scope.ownerId);
    const existing = inFlight.get(scope.projectId);
    if (existing) return existing;
    const attempt = Promise.resolve().then(async () => {
      try {
        await call(scope, "project.fence", undefined, false);
        store.db
          .prepare(
            "UPDATE discord_project_cleanup SET pending=0 WHERE project=? AND owner=?",
          )
          .run(scope.projectId, scope.ownerId);
        return { cleanupPending: false };
      } catch {
        return { cleanupPending: true };
      } finally {
        inFlight.delete(scope.projectId);
      }
    });
    inFlight.set(scope.projectId, attempt);
    return attempt;
  }
  async function reconcile() {
    const deadline = Date.now() + 15000;
    for (const deleted of store.deletions()) {
      if (Date.now() >= deadline) break;
      await revokeProject({ ownerId: deleted.owner, projectId: deleted.id });
    }
  }
  const listDiscordProfiles: ListDiscordProfiles | undefined = features.byob
    ? async (scope) => projectDiscordProfiles(await service.list(scope))
    : undefined;
  return {
    features,
    byob: undefined,
    listDiscordProfiles,
    projectIdentity: undefined,
    identityCurrent: undefined,
    selection,
    reconcile,
    revokeProject,
    cleanupPending,
    close: async () => {},
    async authorizeGuildAndBind(
      flow: GuildAuthorizationChallenge,
      expiresAt: number,
      assertHuman: () => void = () => {},
    ) {
      const scope = { ownerId: flow.owner, projectId: flow.projectId };
      assertHuman();
      const current = (await selection(scope)).identity;
      assertHuman();
      if (
        !current ||
        current.identityId !== flow.identity.identityId ||
        current.applicationId !== flow.identity.applicationId ||
        current.botUserId !== flow.identity.botUserId ||
        current.kind !== flow.identity.kind ||
        current.credentialGeneration !== flow.identity.credentialGeneration ||
        current.status !== "ready"
      )
        throw Error("Discord identity changed");
      await call(scope, "guild.authorize", {
        identity: flow.identity,
        guildId: flow.selection.guildId,
        channelIds: flow.selection.channelIds,
        expiresAt,
      });
      assertHuman();
      const proof = Proof.parse(
        await call(scope, "binding.proof", flow.selection),
      );
      assertHuman();
      const bound = z
        .object({ bindingId: z.string().uuid() })
        .strict()
        .parse(await call(scope, "binding.bind", proof));
      assertHuman();
      return bound;
    },
    register(
      app: FastifyInstance,
      auth: {
        origin: string;
        fixture?: boolean;
        authorize(
          req: FastifyRequest,
          mutation: boolean,
        ): { owner: string; csrf: string };
      },
    ) {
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
      if (features.byob) registerByobRoutes(app, { service, ...auth });
      const scope = (req: FastifyRequest, mutation = false) => {
        const session = auth.authorize(req, mutation);
        if (
          mutation &&
          (req.headers.origin !== auth.origin ||
            req.headers["x-csrf-token"] !== session.csrf ||
            (req.headers["sec-fetch-site"] &&
              !["same-origin", "none"].includes(
                String(req.headers["sec-fetch-site"]),
              )))
        )
          throw Object.assign(Error("Invalid request origin or session"), {
            statusCode: 403,
          });
        const projectId = z
          .object({ projectId: z.string().uuid() })
          .strict()
          .parse(req.params).projectId;
        const result = { ownerId: session.owner, projectId };
        assertProject(result);
        return result;
      };
      if (features.byob || features.bindings) {
        app.get("/api/bots/:projectId/discord-identity", async (req) =>
          selection(scope(req)),
        );
        app.post("/api/bots/:projectId/discord-identity", async (req) =>
          Selection.parse(
            await call(
              scope(req, true),
              "selection.set",
              z
                .object({ identityId: z.string().uuid() })
                .strict()
                .parse(req.body),
            ),
          ),
        );
      }
      if (features.bindings) {
        const root = "/api/bots/:projectId/discord-bindings";
        app.get(root, async (req) =>
          z
            .object({
              bindings: z.array(BindingView).max(160),
              capabilities: EventCapabilityView.optional(),
            })
            .strict()
            .parse(await call(scope(req), "binding.list")),
        );
        app.post(root + "/proof", async (req) =>
          Proof.parse(
            await call(
              scope(req, true),
              "binding.proof",
              GuildSelection.parse(req.body),
            ),
          ),
        );
        app.post(root, async (req) =>
          z
            .object({ bindingId: z.string().uuid() })
            .strict()
            .parse(
              await call(
                scope(req, true),
                "binding.bind",
                Proof.parse(req.body),
              ),
            ),
        );
        app.post(root + "/disconnect", async (req) =>
          z
            .object({ disconnected: z.literal(true) })
            .strict()
            .parse(
              await call(
                scope(req, true),
                "binding.disconnect",
                z
                  .object({ bindingId: z.string().uuid() })
                  .strict()
                  .parse(req.body),
              ),
            ),
        );
      }
      if (features.commands) {
        const root = "/api/bots/:projectId/discord-commands";
        app.post(root + "/plan", async (req) =>
          CommandPlan.parse(
            await call(
              scope(req, true),
              "commands.plan",
              z
                .object({ bindingId: z.string().uuid() })
                .strict()
                .parse(req.body),
            ),
          ),
        );
        app.post(root + "/register", async (req) =>
          CommandPlan.parse(
            await call(
              scope(req, true),
              "commands.register",
              z
                .object({
                  bindingId: z.string().uuid(),
                  digest: z.string().regex(/^[a-f0-9]{64}$/),
                  confirm: z.literal(true),
                })
                .strict()
                .parse(req.body),
            ),
          ),
        );
      }
    },
  };
}
