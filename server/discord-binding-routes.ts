import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ProjectScope, type RoutingIdentity } from "./discord-capabilities.ts";
import { DiscordRouting } from "../runner/discord-routing.ts";

export interface BindingRouteDependencies {
  routing: DiscordRouting;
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
        bindings: deps.routing.bindings(s).map((b) => ({
          bindingId: b.bindingId,
          guildId: b.guildId,
          channelIds: b.channelIds,
          selector: b.selector,
          defaultMessages: b.defaultMessages,
          expiresAt: b.expiresAt,
          state: b.state,
          usable: deps.routing.bindingUsable(s, b.bindingId),
          commandRoot: deps.routing.commandRecord(b.bindingId)?.root,
        })),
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
        b = deps.routing.bind(s, request.body);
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
      deps.routing.revokeBinding(s, bindingId);
      return { disconnected: true };
    } catch {
      return reply.code(403).send({ error: "Discord disconnection rejected" });
    }
  });
}
