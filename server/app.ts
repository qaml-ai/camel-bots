import { registerDiscordDirectory } from "./discord-directory.ts";
import { allowanceExpired } from "../scripts/host-config.ts";
import Fastify from "fastify";
import statics from "@fastify/static";
import {
  randomBytes,
  timingSafeEqual,
  scryptSync,
  randomUUID,
  createHash,
} from "node:crypto";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { Store } from "./store.ts";
import { createDiscordRemotePlatform } from "./discord-remote-platform.ts";
import type { DiscordPlatformEndpoint } from "./discord-platform-rpc.ts";
import {
  GuildAuthorizationChallenge,
  GuildSelection,
  type DiscordGuildAuthorizationProvider,
} from "./discord-guild-authorization.ts";
import {
  createDiscordPlatform,
  type DiscordPlatformDependencies,
} from "./discord-platform.ts";
import { Builder } from "./builder.ts";
import { HostingProvider, type Hosting } from "./hosting.ts";
import { BotService } from "./service.ts";
import { Event, validateFiles } from "./domain.ts";
import { configureSource } from "./source-config.ts";
import type { SourceRuntime } from "./source-workspace.ts";
import { configuredDiscordProvider } from "./auth-discord.ts";
import {
  channelSelection,
  ChannelSelection,
  configuredEnrollmentProvider,
  type DiscordEnrollmentProvider,
} from "./discord-enrollment.ts";
import { Allowance } from "../runner/broker.ts";
import {
  currentLaunchApproval,
  readLaunchApproval,
  assertLaunchWebConfig,
  type LaunchApproval,
} from "../scripts/launch-config.ts";
import type { ObjectStore } from "./file-pipeline/store.mjs";
import {
  discoverIdentityProvider,
  newChallenge,
  type IdentityProvider,
  type LoginChallenge,
} from "./auth-oidc.ts";
const idSchema = z.string().uuid(),
  keySchema = z.string().uuid();
export async function createApp(
  options: {
    dataPath?: string;
    fixture?: boolean;
    hosting?: Hosting;
    sourceRuntime?: SourceRuntime;
    publicOrigin?: string;
    identityProvider?: IdentityProvider;
    publicAccess?: boolean;
    launchApproval?: LaunchApproval;
    sourceObjects?: ObjectStore;
    enrollmentProvider?: DiscordEnrollmentProvider;
    discordPlatform?: Partial<DiscordPlatformDependencies>;
    discordRemote?: {
      endpoint: DiscordPlatformEndpoint;
      guildAuthorizationProvider?: DiscordGuildAuthorizationProvider;
      approval?: { managed: boolean; byob: boolean; commands: boolean };
    };
  } = {},
) {
  const passwordAuth = process.env.AUTH_MODE === "password";
  const publicAccess =
    options.publicAccess ||
    process.env.APP_AUDIENCE === "public" ||
    ["oidc", "discord"].includes(process.env.AUTH_MODE || "");
  const origin =
    options.publicOrigin ||
    process.env.PUBLIC_ORIGIN ||
    "http://127.0.0.1:4310";
  const launch = options.launchApproval
    ? currentLaunchApproval(options.launchApproval)
    : process.env.PRODUCT_MODE === "launch"
      ? readLaunchApproval(process.env.APP_LAUNCH_APPROVAL || "")
      : undefined;
  if (launch) {
    if (!publicAccess || launch.host.publicOrigin !== origin)
      throw Error("Launch requires approved public origin");
    if (!options.launchApproval) assertLaunchWebConfig(launch);
    if (options.fixture) throw Error("Launch cannot use fixture builder");
  }
  if (
    process.env.NODE_ENV === "production" &&
    ((!publicAccess &&
      (!passwordAuth || (process.env.AUTH_PASSWORD?.length || 0) < 12)) ||
      (publicAccess &&
        (!["oidc", "discord"].includes(process.env.AUTH_MODE || "") ||
          !origin.startsWith("https://"))) ||
      process.env.COOKIE_SECURE !== "true")
  )
    throw new Error(
      "Production requires configured authentication and secure cookies; public access requires configured Discord OAuth or OIDC over HTTPS",
    );
  if (
    publicAccess &&
    (new URL(origin).origin !== origin || !origin.startsWith("https://"))
  )
    throw Error("Public access requires an exact HTTPS origin");
  const identityProvider = publicAccess
    ? options.identityProvider ||
      (process.env.AUTH_MODE === "discord"
        ? configuredDiscordProvider(origin)
        : await discoverIdentityProvider(origin))
    : undefined;
  const authKind = identityProvider?.kind || "oidc";
  if (launch && authKind !== "discord")
    throw Error("Launch enrollment requires Discord identity ownership");
  const enrollmentProvider = launch
    ? options.enrollmentProvider || configuredEnrollmentProvider(origin)
    : undefined;
  const EnrollmentChallenge = z
    .object({
      purpose: z.literal("enrollment"),
      challenge: z
        .object({
          state: z.string().min(1).max(200),
          nonce: z.string().min(1).max(200),
          verifier: z.string().min(1).max(200),
        })
        .strict(),
      owner: z.string().regex(/^discord-[a-f0-9]{64}$/),
      bot: idSchema,
      selection: ChannelSelection,
      sessionId: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict();
  const ownerPattern =
    authKind === "discord" ? /^discord-[a-f0-9]{64}$/ : /^oidc-[a-f0-9]{64}$/;
  const sessionCookie = publicAccess ? "__Host-session" : "session";
  const challengeCookie = "__Host-login_challenge";
  const cookieValue = (req: any, name: string) =>
    req.headers.cookie?.match(
      new RegExp(`(?:^|; )${name}=([a-f0-9]{64})(?:;|$)`),
    )?.[1];
  const tlsCert = process.env.TLS_CERT,
    tlsKey = process.env.TLS_KEY;
  if (Boolean(tlsCert) !== Boolean(tlsKey))
    throw Error("Both TLS certificate and private key paths are required");
  const app = Fastify({
    ...(tlsCert && tlsKey
      ? { https: { cert: readFileSync(tlsCert), key: readFileSync(tlsKey) } }
      : {}),
    logger: false,
    bodyLimit: 32768,
    requestTimeout: 110000,
  });
  const dataPath =
    options.dataPath || process.env.CONTROL_DB_PATH || ".data/control.sqlite";
  const store = new Store(dataPath);
  const fixture = Boolean(
    (!launch && publicAccess) ||
    options.fixture ||
    process.env.BUILDER_MODE === "fixture",
  );
  const sourceConfig =
    publicAccess && !launch
      ? { workspace: undefined, close: async () => {} }
      : configureSource(
          store,
          dataPath,
          fixture,
          options.sourceRuntime,
          options.sourceObjects,
          launch?.source.maxExports,
        );
  const source = sourceConfig.workspace;
  if (launch && (fixture || source?.runtime.kind !== "camelrun"))
    throw Error(
      "Launch requires real source provider and builder configuration",
    );
  const hosting =
    options.hosting ||
    new HostingProvider(
      process.env.HOSTING_MODE === "gvisor" ? "live" : "mock",
    );
  if (launch && hosting.mode !== "live")
    throw Error("Launch requires hosted gVisor runner");
  const builder = new Builder(
    store,
    fixture ? "fixture" : "camelrun",
    hosting.test ? (bot) => hosting.test!(bot) : undefined,
    source,
  );
  const service = new BotService(store, builder, hosting, source, launch);
  if (options.discordPlatform && options.discordRemote)
    throw Error("Choose one trusted Discord platform authority");
  const discordRemote = options.discordRemote
    ? await createDiscordRemotePlatform(store, {
        endpoint: options.discordRemote.endpoint,
        guildAuthorization: Boolean(
          options.discordRemote.guildAuthorizationProvider,
        ),
        approval: options.discordRemote.approval,
      })
    : undefined;
  const discordPlatform =
    discordRemote ??
    createDiscordPlatform(
      store,
      options.discordPlatform,
      launch?.gatewayApplicationId,
    );
  const guildAuthorizationProvider =
    options.discordRemote?.guildAuthorizationProvider;
  let deletionClosed = false;
  let reconcilingDeletion: Promise<void> | undefined;
  const reconcileDeleted = () => {
    if (deletionClosed) return Promise.resolve();
    return (reconcilingDeletion ??= service
      .reconcileDeletions()
      .catch(() => {})
      .then(async () => {
        await discordPlatform.reconcile().catch(() => {});
      })
      .finally(() => {
        reconcilingDeletion = undefined;
      }));
  };
  const deletionRetry = setInterval(() => {
    void reconcileDeleted().catch(() => {});
  }, 30000);
  deletionRetry.unref();
  const rates = new Map<string, { n: number; at: number }>();
  app.addHook("onRequest", async (req, reply) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header("Cache-Control", "no-store")
      .header(
        "Content-Security-Policy",
        `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:${discordPlatform.features.byob ? " https://cdn.discordapp.com" : ""}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
      );
    if (req.url.startsWith("/api/")) {
      const now = Date.now();
      if (rates.size > 10000) rates.clear();
      const r = rates.get(req.ip) || { n: 0, at: now };
      if (now - r.at > 60000) {
        r.n = 0;
        r.at = now;
      }
      r.n++;
      rates.set(req.ip, r);
      if (r.n > 100)
        throw Object.assign(new Error("Too many requests; retry in a minute"), {
          statusCode: 429,
        });
      if (
        !["GET", "HEAD"].includes(req.method) &&
        req.headers.origin !== origin
      )
        throw Object.assign(new Error("Invalid request origin"), {
          statusCode: 403,
        });
    }
  });
  const session = (req: any, mutation = false) => {
    const id = cookieValue(req, sessionCookie);
    const s = id
      ? (store.db
          .prepare("SELECT owner,csrf,expires FROM sessions WHERE id=?")
          .get(id) as
          { owner: string; csrf: string; expires: number } | undefined)
      : undefined;
    if (
      !s ||
      s.expires < Date.now() ||
      (publicAccess && !ownerPattern.test(s.owner))
    )
      throw Object.assign(new Error("Sign in to continue"), {
        statusCode: 401,
      });
    if (mutation && req.headers["x-csrf-token"] !== s.csrf)
      throw Object.assign(new Error("Session changed; refresh and retry"), {
        statusCode: 403,
      });
    return s;
  };
  discordPlatform.register(app, { origin, fixture, authorize: session });
  const discordDirectory =
    options.discordRemote?.endpoint && guildAuthorizationProvider
      ? registerDiscordDirectory(app, {
          store,
          origin,
          provider: guildAuthorizationProvider,
          enrollmentProvider,
          endpoint: options.discordRemote.endpoint,
          authorize: (req, mutation) => ({
            owner: session(req, mutation).owner,
            sessionId: cookieValue(req, sessionCookie) || "",
          }),
        })
      : undefined;
  app.addHook("onReady", async () => {
    await reconcileDeleted();
  });
  const issueSession = (req: any, reply: any, owner: string) => {
    const id = randomBytes(32).toString("hex"),
      csrf = randomBytes(24).toString("hex");
    store.db.prepare("DELETE FROM sessions WHERE expires<?").run(Date.now());
    const old = cookieValue(req, sessionCookie);
    if (old) store.db.prepare("DELETE FROM sessions WHERE id=?").run(old);
    const count = store.db.prepare("SELECT count(*) n FROM sessions").get() as {
      n: number;
    };
    if (count.n >= 1000)
      throw Object.assign(Error("Session capacity reached"), {
        statusCode: 429,
      });
    store.db
      .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
      .run(id, owner, csrf, Date.now() + 86400000);
    reply.removeHeader("Set-Cookie");
    reply.header(
      "Set-Cookie",
      `${sessionCookie}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${publicAccess || process.env.COOKIE_SECURE === "true" ? "; Secure" : ""}`,
    );
    return { csrf, owner };
  };
  app.get("/api/auth/config", async () => ({
    mode: publicAccess ? authKind : passwordAuth ? "password" : "local",
    publicAccess,
    builder: builder.mode,
    enrollment: Boolean(enrollmentProvider),
  }));
  app.post("/api/auth/start", async (req, reply) => {
    if (!identityProvider)
      throw Object.assign(Error("Public sign-in is unavailable"), {
        statusCode: 404,
      });
    z.object({}).strict().parse(req.body);
    store.db
      .prepare("DELETE FROM auth_challenges WHERE expires<?")
      .run(Date.now());
    const count = store.db
      .prepare("SELECT count(*) n FROM auth_challenges")
      .get() as { n: number };
    if (count.n >= 1000)
      throw Object.assign(Error("Sign-in capacity reached; retry shortly"), {
        statusCode: 429,
      });
    const challenge = newChallenge(),
      cookie = randomBytes(32).toString("hex");
    let url: string;
    try {
      url = await identityProvider.begin(challenge);
    } catch {
      throw Error("Sign-in is temporarily unavailable");
    }
    if (new URL(url).protocol !== "https:")
      throw Error("Invalid sign-in configuration");
    // begin() awaits PKCE; recheck after it so concurrent starts cannot exceed
    // the persisted bound. The check and insert below are synchronous.
    if (
      (
        store.db.prepare("SELECT count(*) n FROM auth_challenges").get() as {
          n: number;
        }
      ).n >= 1000
    )
      throw Object.assign(Error("Sign-in capacity reached; retry shortly"), {
        statusCode: 429,
      });
    store.db
      .prepare("INSERT INTO auth_challenges VALUES(?,?,?)")
      .run(
        createHash("sha256").update(cookie).digest("hex"),
        JSON.stringify(challenge),
        Date.now() + 300000,
      );
    reply.header(
      "Set-Cookie",
      `${challengeCookie}=${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=300`,
    );
    return { url };
  });
  app.get("/api/auth/callback", async (req, reply) => {
    if (!identityProvider && !guildAuthorizationProvider)
      throw Object.assign(Error("Public sign-in is unavailable"), {
        statusCode: 404,
      });
    const clear = `${challengeCookie}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
    reply.header("Set-Cookie", clear);
    const cookie = cookieValue(req, challengeCookie);
    // Consume before exchanging code. Failed, expired and uncertain callbacks
    // cannot be replayed; the user starts a fresh authorization flow.
    const challenge = cookie
      ? (store.db
          .prepare(
            "DELETE FROM auth_challenges WHERE id=? RETURNING json,expires",
          )
          .get(createHash("sha256").update(cookie).digest("hex")) as
          { json: string; expires: number } | undefined)
      : undefined;
    try {
      if (
        !challenge ||
        challenge.expires <= Date.now() ||
        req.url.length > 4096
      )
        throw Error();
      const saved = JSON.parse(challenge.json);
      if (
        saved.purpose === "discord-directory" ||
        saved.purpose === "discord-directory-install"
      ) {
        if (!discordDirectory) throw Error();
        return reply.redirect(
          "/?connected=" + (await discordDirectory.finish(req, saved)),
        );
      }
      if (saved.purpose === "discord-guild") {
        if (
          !discordRemote ||
          !guildAuthorizationProvider ||
          !discordRemote.features.guildAuthorization
        )
          throw Error();
        const flow = GuildAuthorizationChallenge.parse(saved);
        const assertFlow = () => {
          if (cookieValue(req, sessionCookie) !== flow.sessionId) throw Error();
          const live = store.db
            .prepare("SELECT owner,expires FROM sessions WHERE id=?")
            .get(flow.sessionId) as
            { owner: string; expires: number } | undefined;
          if (!live || live.owner !== flow.owner || live.expires <= Date.now())
            throw Error();
          store.assertActive({ owner: flow.owner, id: flow.projectId });
        };
        assertFlow();
        const result = await guildAuthorizationProvider.finish(
          new URL(req.url, origin),
          flow.challenge,
          flow.selection.guildId,
          flow.owner,
        );
        assertFlow();
        if (
          !Number.isSafeInteger(result.expiresAt) ||
          result.expiresAt <= Date.now() ||
          result.expiresAt > Date.now() + 300000
        )
          throw Error();
        // Root rechecks the exact captured selected identity/generation before
        // accepting bounded human authority and actual bot channel permissions.
        await discordRemote.authorizeGuildAndBind(
          flow,
          result.expiresAt,
          assertFlow,
        );
        assertFlow();
        return reply.redirect("/?connected=" + flow.projectId);
      }
      if (saved.purpose === "enrollment") {
        if (!launch || !enrollmentProvider || !hosting.enroll) throw Error();
        currentLaunchApproval(launch);
        const flow = EnrollmentChallenge.parse(saved);
        const original = store.db
          .prepare("SELECT owner,expires FROM sessions WHERE id=?")
          .get(flow.sessionId) as
          { owner: string; expires: number } | undefined;
        if (
          !original ||
          original.owner !== flow.owner ||
          original.expires <= Date.now()
        )
          throw Error();
        const bot = store.get(flow.bot, flow.owner);
        await enrollmentProvider.finish(
          new URL(req.url, origin),
          flow.challenge,
          flow.selection,
          flow.owner,
        );
        // Recheck logout/expiry after the asynchronous OAuth exchange.
        const live = store.db
          .prepare("SELECT owner,expires FROM sessions WHERE id=?")
          .get(flow.sessionId) as
          { owner: string; expires: number } | undefined;
        if (!live || live.owner !== flow.owner || live.expires <= Date.now())
          throw Error();
        const allowance = Allowance.parse(
          await hosting.enroll(bot, {
            id: randomUUID(),
            owner: flow.owner,
            ...flow.selection,
            expiresAt: new Date(Date.now() + 55000).toISOString(),
          }),
        );
        if (
          allowance.owner !== bot.owner ||
          allowance.bot !== bot.id ||
          allowance.guildId !== flow.selection.guildId ||
          allowance.channelIds.length !== 1 ||
          allowance.channelIds[0] !== flow.selection.channelId
        )
          throw Error();
        bot.connector = {
          kind: "managed",
          applicationId: launch.gatewayApplicationId,
          guildId: allowance.guildId,
          channelId: allowance.channelIds[0],
          secretReady: true,
        };
        store.save(bot);
        return reply.redirect("/?connected=" + bot.id);
      }
      if (!identityProvider) throw Error();
      const owner = await identityProvider.finish(
        new URL(req.url, origin),
        saved as LoginChallenge,
      );
      if (!ownerPattern.test(owner)) throw Error();
      store.admitAccount(owner);
      issueSession(req, reply, owner);
      reply.header("Set-Cookie", clear);
      return reply.redirect("/");
    } catch {
      throw Object.assign(Error("Sign-in failed or expired. Start again."), {
        statusCode: 401,
      });
    }
  });
  app.post("/api/login", async (req, reply) => {
    if (publicAccess)
      throw Object.assign(Error("Use the configured sign-in provider"), {
        statusCode: 403,
      });
    const body = z
      .object({ password: z.string().max(200).optional() })
      .strict()
      .parse(req.body);
    if (passwordAuth) {
      const expected = process.env.AUTH_PASSWORD;
      if (
        !expected ||
        !body.password ||
        !timingSafeEqual(
          scryptSync(body.password, "camel-bots", 32),
          scryptSync(expected, "camel-bots", 32),
        )
      )
        throw Object.assign(new Error("Incorrect password"), {
          statusCode: 401,
        });
    }
    return issueSession(req, reply, "local-owner");
  });
  app.get("/api/session", async (req) => {
    const s = session(req);
    return {
      csrf: s.csrf,
      owner: s.owner,
      builder: builder.mode,
      hosting: hosting.mode === "mock" ? "mock" : "gvisor",
      connectorChoice: launch ? "platform-managed" : "pending",
      gatewayApplicationId: launch?.gatewayApplicationId,
      enrollment: Boolean(enrollmentProvider),
      discordFeatures: discordPlatform.features,
      sourceWorkspace: source?.runtime.kind || "disabled",
      authMode: publicAccess ? authKind : passwordAuth ? "password" : "local",
    };
  });
  app.post("/api/logout", async (req, reply) => {
    session(req, true);
    const id = cookieValue(req, sessionCookie);
    store.db.prepare("DELETE FROM sessions WHERE id=?").run(id!);
    reply.header(
      "Set-Cookie",
      `${sessionCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${publicAccess || process.env.COOKIE_SECURE === "true" ? "; Secure" : ""}`,
    );
    return { ok: true };
  });
  app.get("/api/bots", async (req) => store.list(session(req).owner));
  app.post("/api/bots", async (req) => {
    const s = session(req, true);
    const { name } = z
      .object({ name: z.string().trim().min(1).max(60) })
      .strict()
      .parse(req.body);
    return store.create(s.owner, name, launch);
  });
  app.get("/api/bots/:id", async (req) =>
    store.get(idSchema.parse((req.params as any).id), session(req).owner),
  );
  if (
    discordRemote?.features.guildAuthorization &&
    guildAuthorizationProvider
  ) {
    app.post(
      "/api/bots/:id/discord-guild-authorization",
      async (req, reply) => {
        const signedIn = session(req, true);
        const projectId = idSchema.parse((req.params as { id: string }).id);
        store.assertActive({ owner: signedIn.owner, id: projectId });
        if (
          req.headers["sec-fetch-site"] &&
          !["same-origin", "none"].includes(
            String(req.headers["sec-fetch-site"]),
          )
        )
          throw Object.assign(Error("Invalid request origin"), {
            statusCode: 403,
          });
        const selection = GuildSelection.parse(req.body);
        const identity = (
          await discordRemote.selection({ ownerId: signedIn.owner, projectId })
        ).identity;
        if (!identity || identity.status !== "ready")
          throw Error("Select a verified Discord identity first");
        const challenge = newChallenge(),
          cookie = randomBytes(32).toString("hex");
        const url = new URL(await guildAuthorizationProvider.begin(challenge));
        if (
          url.origin !== "https://discord.com" ||
          url.pathname !== "/oauth2/authorize" ||
          url.username ||
          url.password ||
          url.hash ||
          url.searchParams.get("scope") !== "identify guilds" ||
          url.searchParams.has("permissions") ||
          url.searchParams.has("guild_id")
        )
          throw Error("Invalid Discord authorization configuration");
        session(req, true);
        store.assertActive({ owner: signedIn.owner, id: projectId });
        store.db
          .prepare("DELETE FROM auth_challenges WHERE expires<?")
          .run(Date.now());
        if (
          (
            store.db
              .prepare("SELECT count(*) n FROM auth_challenges")
              .get() as { n: number }
          ).n >= 1000
        )
          throw Error("Authorization capacity reached; retry shortly");
        const flow = GuildAuthorizationChallenge.parse({
          purpose: "discord-guild",
          challenge,
          owner: signedIn.owner,
          projectId,
          sessionId: cookieValue(req, sessionCookie),
          identity,
          selection,
        });
        store.db
          .prepare("INSERT INTO auth_challenges VALUES(?,?,?)")
          .run(
            createHash("sha256").update(cookie).digest("hex"),
            JSON.stringify(flow),
            Date.now() + 300000,
          );
        reply.header(
          "Set-Cookie",
          `${challengeCookie}=${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=300`,
        );
        return { url: url.href };
      },
    );
  }
  app.post("/api/bots/:id/connect-discord", async (req, reply) => {
    const s = session(req, true);
    if (!launch || !enrollmentProvider || !hosting.enroll)
      throw Error("Self-service Discord connection is unavailable");
    currentLaunchApproval(launch);
    const bot = store.get(idSchema.parse((req.params as any).id), s.owner);
    // Keep the former API shape for existing clients; the UI submits picker IDs.
    const input = z
      .union([
        ChannelSelection,
        z.object({ channelUrl: z.string().min(1).max(500) }).strict(),
      ])
      .parse(req.body);
    const selection =
      "channelUrl" in input ? channelSelection(input.channelUrl) : input;
    store.reservePublicOperation(s.owner);
    store.db
      .prepare("DELETE FROM auth_challenges WHERE expires<?")
      .run(Date.now());
    if (
      (
        store.db.prepare("SELECT count(*) n FROM auth_challenges").get() as {
          n: number;
        }
      ).n >= 1000
    )
      throw Error("Connection capacity reached; retry shortly");
    const challenge = newChallenge(),
      cookie = randomBytes(32).toString("hex");
    let url: string;
    try {
      url = await enrollmentProvider.begin(challenge, selection);
    } catch {
      throw Error("Discord connection is temporarily unavailable");
    }
    const target = new URL(url);
    if (
      target.origin !== "https://discord.com" ||
      target.pathname !== "/oauth2/authorize" ||
      target.username ||
      target.password ||
      target.hash
    )
      throw Error("Invalid Discord connection configuration");
    if (
      (
        store.db.prepare("SELECT count(*) n FROM auth_challenges").get() as {
          n: number;
        }
      ).n >= 1000
    )
      throw Error("Connection capacity reached; retry shortly");
    store.db.prepare("INSERT INTO auth_challenges VALUES(?,?,?)").run(
      createHash("sha256").update(cookie).digest("hex"),
      JSON.stringify(
        EnrollmentChallenge.parse({
          purpose: "enrollment",
          challenge,
          owner: s.owner,
          bot: bot.id,
          selection,
          sessionId: cookieValue(req, sessionCookie),
        }),
      ),
      Date.now() + 300000,
    );
    reply.header(
      "Set-Cookie",
      `${challengeCookie}=${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=300`,
    );
    return { url };
  });
  app.get("/api/bots/:id/discord", async (req) => {
    const s = session(req),
      bot = store.get(idSchema.parse((req.params as any).id), s.owner);
    if (!launch || !hosting.enrollment)
      throw Error("Self-service Discord connection is unavailable");
    currentLaunchApproval(launch);
    const raw = await hosting.enrollment(bot);
    if (raw) {
      const a = Allowance.parse(raw);
      if (
        a.owner !== s.owner ||
        a.bot !== bot.id ||
        a.channelIds.length !== 1 ||
        allowanceExpired(a)
      )
        throw Error("Discord connection identity could not be verified");
      bot.connector = {
        kind: "managed",
        applicationId: launch.gatewayApplicationId,
        guildId: a.guildId,
        channelId: a.channelIds[0],
        secretReady: true,
      };
      store.save(bot);
    }
    return bot;
  });
  app.get("/api/deletions", async (req) =>
    store.deletions(session(req).owner).map(({ owner, ...record }) => ({
      ...record,
      discordCleanupPending: discordPlatform.cleanupPending({
        ownerId: owner,
        projectId: record.id,
      }),
    })),
  );
  app.post("/api/bots/:id/:action", async (req, reply) => {
    const s = session(req, true),
      { id, action } = req.params as { id: string; action: string };
    idSchema.parse(id);
    const key = keySchema.parse(req.headers["idempotency-key"]);
    if (action === "delete") {
      const { confirmName } = z
        .object({
          confirmName: z.string().max(60),
          acknowledgeRetention: z.literal(true),
        })
        .strict()
        .parse(req.body);
      const bot = store.archivedBot(id, s.owner);
      if (confirmName !== bot.name)
        throw Object.assign(Error("Type the bot name to confirm deletion"), {
          statusCode: 400,
        });
      store.archive(id, s.owner);
      builder.cancel(id);
      // Primary broker archive is independent of optional Discord adapters.
      const record = await service.remove(s.owner, id, confirmName);
      const cleanup = await discordPlatform
        .revokeProject({ ownerId: s.owner, projectId: id })
        .catch(() => ({ cleanupPending: true }));
      return reply
        .code(
          record.status === "runtime-pending" || cleanup.cleanupPending
            ? 202
            : 200,
        )
        .send({ ...record, discordCleanupPending: cleanup.cleanupPending });
    }
    return service.operation(s.owner, id, key, async (bot) => {
      if (publicAccess) store.reservePublicOperation(s.owner);
      switch (action) {
        case "chat": {
          const { text } = z
            .object({ text: z.string().trim().min(1).max(4000) })
            .strict()
            .parse(req.body);
          return service.chat(bot, text, key);
        }
        case "source-workspace": {
          z.object({ acknowledgeSourceCopy: z.literal(true) })
            .strict()
            .parse(req.body);
          if (!source) throw Error("Source workspaces are not configured");
          return source.migrate(bot);
        }
        case "source-file": {
          const { path, text, version } = z
            .object({
              path: z.string().max(240),
              text: z.string().max(16000),
              version: z.number().int().min(0),
            })
            .strict()
            .parse(req.body);
          if (!source) throw Error("Source workspaces are not configured");
          return source.saveFile(bot, path, text, version);
        }
        case "files": {
          const { files } = z
            .object({ files: z.unknown() })
            .strict()
            .parse(req.body);
          if (bot.workspace)
            throw Error(
              "Source workspace is authoritative; save a versioned source file",
            );
          bot.files = validateFiles(files);
          delete bot.test;
          store.save(bot);
          return bot;
        }
        case "test":
          z.object({}).strict().parse(req.body);
          return service.test(bot, key);
        case "simulate": {
          const event = Event.parse(req.body);
          const { execute } = await import("./sandbox.ts");
          return hosting.simulate
            ? hosting.simulate(bot, event)
            : execute(bot.files, event);
        }
        case "publish": {
          const { version, acknowledgeData } = z
            .object({
              version: z.string().uuid().optional(),
              acknowledgeData: z.boolean().optional(),
            })
            .strict()
            .parse(req.body);
          if (version && !acknowledgeData)
            throw new Error(
              "Rollback changes code, not data. Acknowledge that current data is retained.",
            );
          return service.publish(bot, version, key);
        }
        case "reconcile":
          z.object({}).strict().parse(req.body);
          return service.reconcile(bot);
        case "stop":
          z.object({}).strict().parse(req.body);
          return service.stop(bot);
        default:
          throw Object.assign(new Error("Unknown operation"), {
            statusCode: 404,
          });
      }
    });
  });
  app.get("/api/bots/:id/source", async (req) => {
    const bot = store.get(
      idSchema.parse((req.params as any).id),
      session(req).owner,
    );
    if (!source || !bot.workspace) throw Error("Source workspace unavailable");
    return {
      versions: await source.fileVersions(bot),
      release: bot.sourceRelease,
      mode: source.runtime.kind,
    };
  });
  app.get("/api/bots/:id/runtime", async (req) => {
    const bot = store.get(
      idSchema.parse((req.params as any).id),
      session(req).owner,
    );
    const deployment = await hosting.status(bot);
    if (deployment) bot.deployment = deployment;
    const logs = await hosting.logs(bot);
    bot.runtimeLogs = logs;
    store.save(bot);
    return { deployment, logs };
  });
  app.setErrorHandler((error, req, reply) => {
    const status =
      error instanceof z.ZodError ? 400 : (error as any).statusCode || 400;
    reply.code(status).send({
      error:
        error instanceof z.ZodError
          ? "Invalid input"
          : String((error as Error).message).slice(0, 500),
    });
  });
  const dist = fileURLToPath(new URL("../dist/", import.meta.url));
  if (existsSync(dist)) await app.register(statics, { root: dist });
  else
    app.get("/", async (_, reply) =>
      reply
        .type("text/html")
        .send("Run npm run build before starting the app."),
    );
  app.addHook("onClose", async () => {
    deletionClosed = true;
    clearInterval(deletionRetry);
    await reconcilingDeletion?.catch(() => {});
    try {
      await discordPlatform.close();
    } catch {}
    try {
      await builder.close();
    } finally {
      try {
        await sourceConfig.close();
      } finally {
        store.close();
      }
    }
  });
  return {
    app,
    store,
    service,
    discordPlatform,
    reconcileDeletions: reconcileDeleted,
  };
}
