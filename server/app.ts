import Fastify from "fastify";
import statics from "@fastify/static";
import {
  randomBytes,
  timingSafeEqual,
  scryptSync,
  randomUUID,
} from "node:crypto";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { Store } from "./store.ts";
import { Builder } from "./builder.ts";
import { HostingProvider, type Hosting } from "./hosting.ts";
import { BotService } from "./service.ts";
import { Event, validateFiles } from "./domain.ts";
import { configureSource } from "./source-config.ts";
import type { SourceRuntime } from "./source-workspace.ts";
const idSchema = z.string().uuid(),
  keySchema = z.string().uuid();
export async function createApp(
  options: {
    dataPath?: string;
    fixture?: boolean;
    hosting?: Hosting;
    sourceRuntime?: SourceRuntime;
    publicOrigin?: string;
  } = {},
) {
  const production = process.env.AUTH_MODE === "password";
  if (
    process.env.NODE_ENV === "production" &&
    (!production ||
      (process.env.AUTH_PASSWORD?.length || 0) < 12 ||
      process.env.COOKIE_SECURE !== "true")
  )
    throw new Error(
      "Production requires password auth, secure cookies and a configured password",
    );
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
    options.fixture || process.env.BUILDER_MODE === "fixture",
  );
  const sourceConfig = configureSource(
    store,
    dataPath,
    fixture,
    options.sourceRuntime,
  );
  const source = sourceConfig.workspace;
  const hosting =
    options.hosting ||
    new HostingProvider(
      process.env.HOSTING_MODE === "gvisor" ? "live" : "mock",
    );
  const builder = new Builder(
    store,
    options.fixture || process.env.BUILDER_MODE === "fixture"
      ? "fixture"
      : "camelrun",
    hosting.test ? (bot) => hosting.test!(bot) : undefined,
    source,
  );
  const service = new BotService(store, builder, hosting, source);
  const rates = new Map<string, { n: number; at: number }>();
  const origin =
    options.publicOrigin ||
    process.env.PUBLIC_ORIGIN ||
    "http://127.0.0.1:4310";
  app.addHook("onRequest", async (req, reply) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "same-origin")
      .header("Cache-Control", "no-store")
      .header(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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
    const id = req.headers.cookie?.match(/(?:^|; )session=([a-f0-9]{64})/)?.[1];
    const s = id
      ? (store.db
          .prepare("SELECT owner,csrf,expires FROM sessions WHERE id=?")
          .get(id) as
          { owner: string; csrf: string; expires: number } | undefined)
      : undefined;
    if (!s || s.expires < Date.now())
      throw Object.assign(new Error("Sign in to continue"), {
        statusCode: 401,
      });
    if (mutation && req.headers["x-csrf-token"] !== s.csrf)
      throw Object.assign(new Error("Session changed; refresh and retry"), {
        statusCode: 403,
      });
    return s;
  };
  app.post("/api/login", async (req, reply) => {
    const body = z
      .object({ password: z.string().max(200).optional() })
      .strict()
      .parse(req.body);
    if (production) {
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
    const id = randomBytes(32).toString("hex"),
      csrf = randomBytes(24).toString("hex");
    store.db.prepare("DELETE FROM sessions WHERE expires<?").run(Date.now());
    store.db
      .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
      .run(id, "local-owner", csrf, Date.now() + 86400000);
    reply.header(
      "Set-Cookie",
      `session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${process.env.COOKIE_SECURE === "true" ? "; Secure" : ""}`,
    );
    return { csrf, owner: "local-owner" };
  });
  app.get("/api/session", async (req) => {
    const s = session(req);
    return {
      csrf: s.csrf,
      owner: s.owner,
      builder: builder.mode,
      hosting: hosting.mode === "mock" ? "mock" : "gvisor",
      connectorChoice: "pending",
      sourceWorkspace: source?.runtime.kind || "disabled",
      authMode: production ? "password" : "local",
    };
  });
  app.post("/api/logout", async (req, reply) => {
    session(req, true);
    const id = req.headers.cookie?.match(/session=([a-f0-9]{64})/)?.[1];
    store.db.prepare("DELETE FROM sessions WHERE id=?").run(id!);
    reply.header(
      "Set-Cookie",
      "session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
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
    return store.create(s.owner, name);
  });
  app.get("/api/bots/:id", async (req) =>
    store.get(idSchema.parse((req.params as any).id), session(req).owner),
  );
  app.post("/api/bots/:id/:action", async (req) => {
    const s = session(req, true),
      { id, action } = req.params as { id: string; action: string };
    idSchema.parse(id);
    const key = keySchema.parse(req.headers["idempotency-key"]);
    return service.operation(s.owner, id, key, async (bot) => {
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
    await builder.close();
    await sourceConfig.close();
    store.close();
  });
  return { app, store, service };
}
