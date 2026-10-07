import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DiscordEnrollmentProvider } from "./discord-enrollment.ts";
import type { Store } from "./store.ts";
import type { DiscordPlatformEndpoint } from "./discord-platform-rpc.ts";
import type { DiscordGuildAuthorizationProvider } from "./discord-guild-authorization.ts";
import { newChallenge } from "./auth-oidc.ts";
import { createHash, randomBytes } from "node:crypto";
import { Snowflake } from "./discord-capabilities.ts";

export const DiscordServers = z
  .array(z.object({ id: Snowflake, name: z.string().min(1).max(100) }).strict())
  .max(200);
export const DiscordChannels = z
  .array(z.object({ id: Snowflake, name: z.string().min(1).max(100) }).strict())
  .max(500);
const Snapshot = z
  .object({ servers: DiscordServers, expiresAt: z.number().int().positive() })
  .strict();
const Flow = z
  .object({
    purpose: z.enum(["discord-directory", "discord-directory-install"]),
    guildId: Snowflake.optional(),
    projectId: z.string().uuid(),
    owner: z.string(),
    sessionId: z.string(),
    challenge: z
      .object({ state: z.string(), nonce: z.string(), verifier: z.string() })
      .strict(),
  })
  .strict();
type Context = { owner: string; sessionId: string };
// Names and IDs only, in memory for <=5min. OAuth credentials are discarded by
// the provider. Restart/logout/expiry requires fresh user authorization.
export function registerDiscordDirectory(
  app: FastifyInstance,
  deps: {
    store: Store;
    origin: string;
    provider: DiscordGuildAuthorizationProvider;
    endpoint: DiscordPlatformEndpoint;
    enrollmentProvider?: DiscordEnrollmentProvider;
    authorize(req: FastifyRequest, mutation?: boolean): Context;
    now?: () => number;
  },
) {
  const snapshots = new Map<string, z.infer<typeof Snapshot>>();
  const now = deps.now ?? Date.now;
  const key = (c: Context, projectId: string) =>
    JSON.stringify([c.owner, c.sessionId, projectId]);
  function context(req: FastifyRequest, mutation = false) {
    const c = deps.authorize(req, mutation),
      projectId = z
        .string()
        .uuid()
        .parse((req.params as { id: string }).id);
    deps.store.assertActive({ owner: c.owner, id: projectId });
    return { ...c, projectId };
  }
  function snapshot(c: Context & { projectId: string }) {
    const value = snapshots.get(key(c, c.projectId));
    if (!value || value.expiresAt <= now()) {
      snapshots.delete(key(c, c.projectId));
      throw Object.assign(Error("Load your Discord servers again."), {
        statusCode: 409,
      });
    }
    return value;
  }
  function assertLive(req: FastifyRequest, c: Context & { projectId: string }) {
    const live = deps.authorize(req);
    if (live.owner !== c.owner || live.sessionId !== c.sessionId)
      throw Error("Session changed");
    deps.store.assertActive({ owner: c.owner, id: c.projectId });
  }
  app.get("/api/bots/:id/discord-directory", async (req) => {
    const c = context(req);
    const value = snapshots.get(key(c, c.projectId));
    if (!value || value.expiresAt <= now())
      return { servers: [], expiresAt: null, authorizationRequired: true };
    return { ...value, authorizationRequired: false };
  });
  app.post("/api/bots/:id/discord-directory/authorize", async (req, reply) => {
    const c = context(req, true);
    z.object({}).strict().parse(req.body);
    if (!deps.provider.discover) throw Error("Server selection is unavailable");
    deps.store.reservePublicOperation(c.owner);
    const challenge = newChallenge(),
      cookie = randomBytes(32).toString("hex");
    const url = new URL(await deps.provider.begin(challenge));
    if (
      url.origin !== "https://discord.com" ||
      url.pathname !== "/oauth2/authorize" ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.get("scope") !== "identify guilds" ||
      url.searchParams.get("state") !== challenge.state ||
      url.searchParams.get("redirect_uri") !==
        deps.origin + "/api/auth/callback" ||
      url.searchParams.has("permissions") ||
      url.searchParams.has("guild_id")
    )
      throw Error("Invalid Discord authorization configuration");
    assertLive(req, c);
    deps.store.db
      .prepare("DELETE FROM auth_challenges WHERE expires<?")
      .run(now());
    if (
      Number(
        deps.store.db.prepare("SELECT count(*) n FROM auth_challenges").get()!
          .n,
      ) >= 1000
    )
      throw Error("Authorization capacity reached");
    deps.store.db
      .prepare("INSERT INTO auth_challenges VALUES(?,?,?)")
      .run(
        createHash("sha256").update(cookie).digest("hex"),
        JSON.stringify(
          Flow.parse({ ...c, purpose: "discord-directory", challenge }),
        ),
        now() + 300000,
      );
    reply.header(
      "Set-Cookie",
      `__Host-login_challenge=${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=300`,
    );
    return { url: url.href };
  });
  app.post("/api/bots/:id/discord-directory/install", async (req, reply) => {
    const c = context(req, true),
      body = z.object({ guildId: Snowflake }).strict().parse(req.body),
      value = snapshot(c);
    if (
      !deps.enrollmentProvider ||
      !value.servers.some((server) => server.id === body.guildId)
    )
      throw Object.assign(Error("Server installation is unavailable"), {
        statusCode: 403,
      });
    deps.store.reservePublicOperation(c.owner);
    const challenge = newChallenge(),
      cookie = randomBytes(32).toString("hex");
    // Enrollment provider's begin only uses guildId; no channel is granted or
    // hosting slot allocated until the user selects a real channel afterwards.
    const url = new URL(
      await deps.enrollmentProvider.begin(challenge, {
        guildId: body.guildId,
        channelId: body.guildId,
      }),
    );
    if (
      url.origin !== "https://discord.com" ||
      url.pathname !== "/oauth2/authorize" ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.get("scope") !== "identify guilds bot" ||
      url.searchParams.get("permissions") !== "3072" ||
      url.searchParams.get("guild_id") !== body.guildId ||
      url.searchParams.get("disable_guild_select") !== "true" ||
      url.searchParams.get("state") !== challenge.state ||
      url.searchParams.get("redirect_uri") !==
        deps.origin + "/api/auth/callback"
    )
      throw Error("Invalid bot installation configuration");
    assertLive(req, c);
    snapshot(c);
    deps.store.db
      .prepare("DELETE FROM auth_challenges WHERE expires<?")
      .run(now());
    if (
      Number(
        deps.store.db.prepare("SELECT count(*) n FROM auth_challenges").get()!
          .n,
      ) >= 1000
    )
      throw Error("Authorization capacity reached");
    deps.store.db.prepare("INSERT INTO auth_challenges VALUES(?,?,?)").run(
      createHash("sha256").update(cookie).digest("hex"),
      JSON.stringify(
        Flow.parse({
          ...c,
          purpose: "discord-directory-install",
          guildId: body.guildId,
          challenge,
        }),
      ),
      now() + 300000,
    );
    reply.header(
      "Set-Cookie",
      `__Host-login_challenge=${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=300`,
    );
    return { url: url.href };
  });
  app.get("/api/bots/:id/discord-directory/:guildId/channels", async (req) => {
    const c = context(req),
      guildId = Snowflake.parse((req.params as { guildId: string }).guildId),
      value = snapshot(c);
    if (!value.servers.some((s) => s.id === guildId))
      throw Object.assign(Error("Server is not authorized for this session"), {
        statusCode: 403,
      });
    const result = await deps.endpoint.call({
      method: "directory.channels",
      scope: { ownerId: c.owner, projectId: c.projectId },
      payload: {
        guildId,
        expiresAt: value.expiresAt,
        managed: (req.query as { managed?: string }).managed === "true",
      },
    });
    assertLive(req, c);
    snapshot(c);
    const channels = DiscordChannels.parse(result);
    return { channels };
  });
  app.addHook("onClose", async () => {
    snapshots.clear();
  });
  return {
    async finish(req: FastifyRequest, saved: unknown) {
      const flow = Flow.parse(saved),
        c = {
          owner: flow.owner,
          sessionId: flow.sessionId,
          projectId: flow.projectId,
        };
      assertLive(req, c);
      if (flow.purpose === "discord-directory-install") {
        if (!flow.guildId || !deps.enrollmentProvider)
          throw Error("Installation unavailable");
        if (!snapshot(c).servers.some((server) => server.id === flow.guildId))
          throw Error("Server authorization expired");
        await deps.enrollmentProvider.finish(
          new URL(req.url, deps.origin),
          flow.challenge,
          { guildId: flow.guildId, channelId: flow.guildId },
          flow.owner,
        );
        assertLive(req, c);
        snapshot(c);
        return flow.projectId;
      }
      if (!deps.provider.discover) throw Error("Discord discovery unavailable");
      const value = Snapshot.parse(
        await deps.provider.discover(
          new URL(req.url, deps.origin),
          flow.challenge,
          flow.owner,
        ),
      );
      assertLive(req, c);
      if (
        value.expiresAt <= now() ||
        value.expiresAt > now() + 300000 ||
        new Set(value.servers.map((s) => s.id)).size !== value.servers.length
      )
        throw Error("Server authorization expired");
      for (const [id, v] of snapshots)
        if (v.expiresAt <= now()) snapshots.delete(id);
      if (snapshots.size >= 1000 && !snapshots.has(key(c, c.projectId)))
        throw Error("Server selection capacity reached");
      snapshots.set(key(c, c.projectId), value);
      return flow.projectId;
    },
  };
}
