import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ProjectScope,
  BotAlias,
  EventSubscriptions,
  type RoutingIdentity,
} from "./discord-capabilities.ts";
import type { DiscordRouting } from "../runner/discord-routing.ts";

type MaybePromise<T> = T | Promise<T>;
// Metadata/proof transport only. No credential or Gateway capability crosses
// this boundary; the runner retains exclusive registry and Discord ownership.
export interface DiscordBindingBridge {
  bindings(
    scope: ProjectScope,
  ): MaybePromise<ReturnType<DiscordRouting["bindings"]>>;
  eventCapabilities?(
    scope: ProjectScope & { identityId: string },
  ): MaybePromise<ReturnType<DiscordRouting["eventCapabilities"]>>;
  bindingUsable(scope: ProjectScope, id: string): MaybePromise<boolean>;
  commandRecord(
    id: string,
  ): MaybePromise<ReturnType<DiscordRouting["commandRecord"]>>;
  issueBindingProof(
    scope: ProjectScope,
    input: unknown,
  ): ReturnType<DiscordRouting["issueBindingProof"]>;
  bind(
    scope: ProjectScope,
    input: unknown,
  ): MaybePromise<ReturnType<DiscordRouting["bind"]>>;
  revokeBinding(scope: ProjectScope, id: string): MaybePromise<void>;
  fenceProject(scope: ProjectScope): MaybePromise<void>;
}

export interface BindingRouteDependencies {
  routing: DiscordBindingBridge;
  // The integrator supplies its existing session/ownership check. Returning an
  // arbitrary client owner/project identity is never sufficient authorization.
  authorize(request: FastifyRequest, projectId: string): Promise<ProjectScope>;
  assertMutation(request: FastifyRequest): void; // existing exact origin + CSRF
  projectIdentity(scope: ProjectScope): RoutingIdentity;
}
export function registerDiscordBindingRoutes(
  app: FastifyInstance,
  deps: BindingRouteDependencies,
) {
  const params = z.object({ projectId: z.string().uuid() }).strict(),
    selection = z
      .object({
        guildId: z.string().regex(/^\d{17,20}$/),
        channelIds: z
          .array(z.string().regex(/^\d{17,20}$/))
          .min(1)
          .max(16),
        defaultMessages: z.boolean(),
        alias: BotAlias.optional(),
        events: EventSubscriptions.optional(),
      })
      .strict();
  async function scope(request: FastifyRequest) {
    const { projectId } = params.parse(request.params),
      scope = ProjectScope.parse(await deps.authorize(request, projectId));
    if (scope.projectId !== projectId) throw Error("Project scope differs");
    return scope;
  }
  const prefix = "/api/bots/:projectId/discord-bindings";
  app.get(prefix, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const s = await scope(request);
      return {
        capabilities: await deps.routing.eventCapabilities?.({
          ...s,
          identityId: deps.projectIdentity(s).identityId,
        }),
        bindings: await Promise.all(
          (await deps.routing.bindings(s)).map(async (b) => ({
            bindingId: b.bindingId,
            guildId: b.guildId,
            channelIds: b.channelIds,
            selector: b.selector,
            alias: b.alias,
            events: b.events,
            capabilities: await deps.routing.eventCapabilities?.(b),
            defaultMessages: b.defaultMessages,
            expiresAt: b.expiresAt,
            state: b.state,
            usable: await deps.routing.bindingUsable(s, b.bindingId),
            commandRoot: (await deps.routing.commandRecord(b.bindingId))?.root,
          })),
        ),
      };
    } catch {
      return reply.code(403).send({ error: "Discord connections unavailable" });
    }
  });
  app.post(prefix + "/proof", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      deps.assertMutation(request);
      const s = await scope(request),
        body = selection.parse(request.body),
        identity = deps.projectIdentity(s);
      return await deps.routing.issueBindingProof(s, {
        ...body,
        identityId: identity.identityId,
      });
    } catch {
      return reply.code(403).send({
        error: "Discord installation authorization could not be verified",
      });
    }
  });
  app.post(prefix, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      deps.assertMutation(request);
      const s = await scope(request),
        b = await deps.routing.bind(s, request.body);
      return { bindingId: b.bindingId };
    } catch {
      return reply.code(403).send({ error: "Discord binding rejected" });
    }
  });
  app.post(prefix + "/disconnect", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      deps.assertMutation(request);
      const s = await scope(request),
        { bindingId } = z
          .object({ bindingId: z.string().uuid() })
          .strict()
          .parse(request.body);
      await deps.routing.revokeBinding(s, bindingId);
      return { disconnected: true };
    } catch {
      return reply.code(403).send({ error: "Discord disconnection rejected" });
    }
  });
}
