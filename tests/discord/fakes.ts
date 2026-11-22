/** Discord faked at the HTTP and WebSocket boundary: a local REST server, a gateway server, and real Ed25519 keys. */

import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: any;
  /** A multipart request's files (its body is its payload_json). */
  files?: Array<{ field: string; name: string; type: string; data: Buffer }>;
  /** A multipart request's text fields (a sticker's name and tags). */
  fields?: Record<string, string>;
  at: number;
}

export interface FakeResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Never answer (for timeouts). */
  hang?: boolean;
  delayMs?: number;
}

export type FakeHandler = (req: RecordedRequest) => FakeResponse | undefined | Promise<FakeResponse | undefined>;

/** A fake Discord REST API. Unhandled requests get 200 `{ id }` with a fresh snowflake. */
export class FakeRest {
  readonly requests: RecordedRequest[] = [];
  handler: FakeHandler = () => undefined;
  #server!: Server;
  #nextId = 1_100_000_000_000_000_000n;
  url = "";

  nextId(): string {
    return String(this.#nextId++);
  }

  async start(): Promise<this> {
    this.#server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      const text = raw.toString("utf8");
      let body: any = text;
      let files: RecordedRequest["files"];
      let fields: RecordedRequest["fields"];
      if (String(req.headers["content-type"]).startsWith("multipart/form-data")) {
        const form = await new Request("http://fake", { method: "POST", headers: { "content-type": req.headers["content-type"]! }, body: raw }).formData();
        body = JSON.parse(String(form.get("payload_json")));
        files = [];
        fields = {};
        for (const [field, value] of form) {
          if (typeof value !== "string") files.push({ field, name: value.name, type: value.type, data: Buffer.from(await value.arrayBuffer()) });
          else if (field !== "payload_json") fields[field] = value;
        }
      } else {
        try {
          body = text ? JSON.parse(text) : null;
        } catch {}
      }
      const recorded: RecordedRequest = { method: req.method!, path: req.url!.replace(/^\/api\/v10/, ""), headers: req.headers, body, ...(files ? { files } : {}), ...(fields && Object.keys(fields).length ? { fields } : {}), at: Date.now() };
      this.requests.push(recorded);
      const out = (await this.handler(recorded)) ?? { body: { id: this.nextId() } };
      if (out.hang) return;
      if (out.delayMs) await new Promise((r) => setTimeout(r, out.delayMs));
      if (res.destroyed) return;
      res.writeHead(out.status ?? 200, { "content-type": "application/json", ...out.headers });
      res.end(out.status === 204 ? undefined : JSON.stringify(out.body ?? null));
    });
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/api/v10`;
    return this;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  find(method: string, path: string | RegExp): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && (typeof path === "string" ? r.path === path : path.test(r.path)));
  }
}

export interface GatewayConnection {
  ws: WebSocket;
  path: string;
  received: any[];
  /** Send a payload to the client. */
  send(payload: unknown): void;
  /** The close code once the client closed it. */
  closeCode?: number;
}

/**
 * A fake gateway: HELLO on connect, READY on IDENTIFY, RESUMED (after replaying `missed`) on RESUME, acks heartbeats
 * unless `ackHeartbeats` is off. Every connection and payload is recorded.
 */
export class FakeGateway {
  readonly connections: GatewayConnection[] = [];
  readonly sessions = new Map<string, { shard: [number, number]; seq: number; log: Array<{ s: number; t: string; d: unknown }> }>();
  heartbeatInterval = 50;
  ackHeartbeats = true;
  /** Off: connections get no HELLO (a handshake that never completes). */
  sendHello = true;
  /** Off: IDENTIFY gets no READY. */
  answerIdentify = true;
  /** Dispatches replayed to a resuming session before RESUMED. */
  missed: Array<{ t: string; d: unknown }> = [];
  #wss!: WebSocketServer;
  #nextSession = 1;
  /** Each session's live connection: the one it identified or last resumed on. */
  readonly #live = new Map<string, GatewayConnection>();
  url = "";
  #waiters: Array<() => void> = [];

  async start(): Promise<this> {
    this.#wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => this.#wss.once("listening", () => resolve()));
    this.url = `ws://127.0.0.1:${(this.#wss.address() as AddressInfo).port}`;
    this.#wss.on("connection", (ws, req) => {
      const conn: GatewayConnection = { ws, path: req.url ?? "/", received: [], send: (p) => ws.send(JSON.stringify(p)) };
      this.connections.push(conn);
      ws.on("close", (code) => {
        conn.closeCode = code;
        this.#wake();
      });
      let session: string | null = null;
      ws.on("message", (raw) => {
        const payload = JSON.parse(raw.toString());
        conn.received.push(payload);
        if (payload.op === 1 && this.ackHeartbeats) conn.send({ op: 11 });
        if (payload.op === 2 && this.answerIdentify) {
          session = `session-${this.#nextSession++}`;
          this.sessions.set(session, { shard: payload.d.shard, seq: 0, log: [] });
          this.#live.set(session, conn);
          this.dispatch(conn, session, "READY", { session_id: session, resume_gateway_url: `${this.url}/resume`, user: { id: "999000000000000001", username: "camel", bot: true }, guilds: [] });
        }
        if (payload.op === 6) {
          const known = this.sessions.get(payload.d.session_id);
          if (!known) return conn.send({ op: 9, d: false });
          session = payload.d.session_id;
          this.#live.set(session!, conn);
          // As Discord: everything after the sequence the client last saw, again, then anything held for it.
          for (const m of known.log.filter((m) => m.s > (payload.d.seq ?? 0))) conn.send({ op: 0, t: m.t, s: m.s, d: m.d });
          for (const m of this.missed.splice(0)) this.dispatch(conn, session!, m.t, m.d);
          this.dispatch(conn, session!, "RESUMED", null);
        }
        this.#wake();
      });
      if (this.sendHello) conn.send({ op: 10, d: { heartbeat_interval: this.heartbeatInterval } });
      this.#wake();
    });
    return this;
  }

  /**
   * Send a dispatch to a session wherever it is now, as Discord does: on its live connection, or, while it is between
   * connections (a reconnect after a missed heartbeat ack), replayed when it resumes.
   */
  dispatchTo(session: string, t: string, d: unknown): void {
    const conn = this.#live.get(session);
    if (conn && conn.ws.readyState === conn.ws.OPEN) this.dispatch(conn, session, t, d);
    else this.missed.push({ t, d });
  }

  /**
   * Send a dispatch to every session, as Discord sends a shard's events to each session open for it: live ones get it
   * now, ones between connections when they resume.
   */
  broadcast(t: string, d: unknown): void {
    for (const session of this.sessions.keys()) {
      const conn = this.#live.get(session);
      if (conn && conn.ws.readyState === conn.ws.OPEN && conn.closeCode === undefined) this.dispatch(conn, session, t, d);
      else {
        const s = this.sessions.get(session)!;
        s.log.push({ s: ++s.seq, t, d });
      }
    }
  }

  /** The session a connection identified or last resumed on. */
  sessionOf(conn: GatewayConnection): string | undefined {
    return [...this.#live].find(([, live]) => live === conn)?.[0];
  }

  dispatch(conn: GatewayConnection, session: string, t: string, d: unknown): void {
    const s = this.sessions.get(session)!;
    s.seq++;
    s.log.push({ s: s.seq, t, d });
    conn.send({ op: 0, t, s: s.seq, d });
  }

  #wake(): void {
    for (const w of this.#waiters.splice(0)) w();
  }

  /** Resolve when `predicate` holds, re-checking on every gateway event (fails after `timeoutMs`). */
  async until(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the gateway");
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
        setTimeout(resolve, 20);
      });
    }
  }

  async stop(): Promise<void> {
    for (const c of this.connections) c.ws.terminate();
    await new Promise((resolve) => this.#wss.close(resolve));
  }
}

export interface KeyPair {
  publicKeyHex: string;
  privateKey: KeyObject;
}

export function ed25519(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return { publicKeyHex: der.subarray(der.length - 32).toString("hex"), privateKey };
}

export function signRequest(key: KeyObject, body: string, timestamp = String(Math.floor(Date.now() / 1000))) {
  return { "x-signature-ed25519": sign(null, Buffer.from(timestamp + body), key).toString("hex"), "x-signature-timestamp": timestamp };
}

export async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

let counter = 0n;
/** A snowflake for "now" (so `at` decodes to the current time), unique per call. */
export function snowflake(): string {
  return String(((BigInt(Date.now()) - 1420070400000n) << 22n) + (counter++ % 4096n));
}

export interface FakeApp {
  id: string;
  token: string;
  botUserId: string;
  owner: string;
  team?: { owner_user_id: string; members: Array<{ membership_state: number; role?: string; user: { id: string } }> };
  username: string;
  avatar: string | null;
  banner: string | null;
  description: string;
  flags: number;
  keys: KeyPair;
  endpoint: string | null;
  codeGrant: boolean;
  /** Its global commands, as Discord keeps them. */
  commands: any[];
  /** Guilds the bot is in. */
  guilds: Array<{ id: string; name: string; approximate_member_count?: number }>;
  /** Its OAuth2 redirects, which only its owner can change (in the portal): a PATCH ignores them, as Discord does. */
  redirects?: string[];
  /**
   * Its install settings by integration type (`integration_types_config`). A new app's, as Discord makes it: a guild
   * install and a user install, each with `applications.commands` alone (its link adds no bot).
   */
  installConfig: Record<string, any>;
  /** Its Custom URL install link, or null (Discord Provided Link). */
  customInstallUrl: string | null;
}

/**
 * Bring-your-own Discord applications on a FakeRest: each answers, with its own bot token, GET/PATCH /users/@me and
 * /applications/@me, its global commands, and /users/@me/guilds. Setting the interactions endpoint PINGs it signed,
 * as Discord does, when `pingEndpoint` is on, and fails unless it answers PONG. Other requests, its own included, return
 * undefined (the FakeRest's own handling).
 */
export class FakeApps {
  readonly apps = new Map<string, FakeApp>();
  /** Every app id added, which the public lookup (/applications/:id/rpc) finds unless it was deleted (`deleteApp`). */
  readonly known = new Set<string>();
  readonly deleted = new Set<string>();
  pingEndpoint = false;
  #next = 0;
  #resets = 0;

  add(partial: Partial<FakeApp> = {}): FakeApp {
    const n = ++this.#next;
    const id = partial.id ?? `70000000000000${String(n).padStart(4, "0")}`;
    const app: FakeApp = {
      id, token: partial.token ?? `${Buffer.from(id).toString("base64url")}.GaBcDe.${"x".repeat(30)}${n}`, botUserId: id, owner: "300000000000000001",
      username: `app${n}`, avatar: null, banner: null, description: "", flags: 1 << 19, keys: ed25519(), endpoint: null, codeGrant: false, commands: [], guilds: [], redirects: [],
      installConfig: { "0": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } }, "1": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } } },
      customInstallUrl: null,
      ...partial,
    };
    this.apps.set(app.token, app);
    this.known.add(app.id);
    return app;
  }

  /** Deleted in the developer portal: its token is refused, and the public lookup says Unknown Application. */
  deleteApp(app: FakeApp): void {
    this.apps.delete(app.token);
    this.deleted.add(app.id);
  }

  /**
   * Reset Token in the developer portal: the old token is refused, the app stays. Returns the new token, never one any
   * app had before (its middle part isn't add's, and each reset counts up): a random suffix sometimes rolled the old one.
   */
  resetToken(app: FakeApp): string {
    this.apps.delete(app.token);
    app.token = `${Buffer.from(app.id).toString("base64url")}.Reset.${"y".repeat(30)}${++this.#resets}`;
    this.apps.set(app.token, app);
    return app.token;
  }

  byId(id: string): FakeApp | undefined {
    return [...this.apps.values()].find((app) => app.id === id);
  }

  async handle(req: RecordedRequest): Promise<FakeResponse | undefined> {
    const lookup = /^\/applications\/(\d+)\/rpc$/.exec(req.path);
    if (lookup && req.method === "GET") {
      const id = lookup[1]!;
      return this.known.has(id) && !this.deleted.has(id) ? { body: { id, name: `App ${id}`, description: "" } } : { status: 404, body: { message: "Unknown Application", code: 10002 } };
    }
    const auth = String(req.headers.authorization ?? "");
    const mine = /^\/(users\/@me|applications\/@me|applications\/\d+\/commands)/.test(req.path);
    const app = auth.startsWith("Bot ") ? this.apps.get(auth.slice(4)) : undefined;
    if (!app) return mine && auth.startsWith("Bot ") ? { status: 401, body: { message: "401: Unauthorized", code: 0 } } : undefined;
    const path = req.path.split("?")[0];
    if (path === "/users/@me" && req.method === "GET") return { body: { id: app.botUserId, username: app.username, avatar: app.avatar, banner: app.banner, bot: true } };
    if (path === "/users/@me" && req.method === "PATCH") {
      if (req.body.username !== undefined) app.username = req.body.username;
      if (req.body.avatar !== undefined) app.avatar = req.body.avatar === null ? null : `a${"0".repeat(31)}`;
      if (req.body.banner !== undefined) app.banner = req.body.banner === null ? null : `b${"0".repeat(31)}`;
      return { body: { id: app.botUserId, username: app.username, avatar: app.avatar, banner: app.banner, bot: true } };
    }
    if (path === "/users/@me/guilds") return { body: app.guilds };
    const view = () => ({
      id: app.id, name: `App ${app.username}`, description: app.description, verify_key: app.keys.publicKeyHex, flags: app.flags, bot: { id: app.botUserId },
      ...(app.team ? { team: app.team, owner: { id: "0" } } : { owner: { id: app.owner } }), bot_require_code_grant: app.codeGrant, interactions_endpoint_url: app.endpoint,
      approximate_guild_count: app.guilds.length, redirect_uris: app.redirects, integration_types_config: app.installConfig,
      ...(app.customInstallUrl ? { custom_install_url: app.customInstallUrl } : {}),
    });
    if (path === "/applications/@me" && req.method === "GET") return { body: view() };
    if (path === "/applications/@me" && req.method === "PATCH") {
      if ("interactions_endpoint_url" in req.body) {
        const url = req.body.interactions_endpoint_url;
        if (url && this.pingEndpoint) {
          const body = JSON.stringify({ id: snowflake(), application_id: app.id, type: 1, token: "ping", version: 1 });
          const ok = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...signRequest(app.keys.privateKey, body) }, body })
            .then(async (response) => response.ok && (await response.json()).type === 1, () => false);
          if (!ok) return { status: 400, body: { code: 50035, message: "Invalid Form Body", errors: { interactions_endpoint_url: { _errors: [{ code: "APPLICATION_INTERACTIONS_ENDPOINT_URL_INVALID", message: `The specified interactions endpoint url could not be verified.` }] } } } };
        }
        app.endpoint = url || null;
      }
      if (req.body.description !== undefined) app.description = req.body.description;
      if (req.body.flags !== undefined) app.flags = req.body.flags;
      // Replaced whole, as Discord does: a type left out is no longer supported.
      if (req.body.integration_types_config !== undefined) app.installConfig = structuredClone(req.body.integration_types_config);
      return { body: view() };
    }
    const commands = /^\/applications\/(\d+)\/commands$/.exec(path);
    if (commands && commands[1] === app.id) {
      if (req.method === "GET") return { body: app.commands };
      if (req.method === "PUT") {
        // Discord's Activity entry point (type 4) can't be dropped in a bulk overwrite.
        const entry = app.commands.find((c) => c.type === 4);
        if (entry && !(req.body as any[]).some((c) => c.type === 4 && (c.id === entry.id || c.name === entry.name))) {
          return { status: 400, body: { code: 50240, message: "You cannot remove this app's Entry Point command in a bulk update operation. Please include the Entry Point command in your update request or delete it separately." } };
        }
        app.commands = (req.body as any[]).map((command) => ({ id: app.commands.find((c) => c.name === command.name)?.id ?? snowflake(), application_id: app.id, ...command }));
        return { body: app.commands };
      }
    }
    return undefined;
  }
}

/** An entitlement as Discord keeps it (type 1: a purchase, including current subscriptions; 4: Application Test Mode; 8: a legacy subscription). */
export interface FakeEntitlement {
  id: string; sku_id: string; application_id: string; user_id: string; type: number; deleted: boolean; consumed: boolean;
  starts_at: string | null; ends_at: string | null;
}
/** A user subscription as Discord keeps it (status ACTIVE 0, INACTIVE 1, ENDING 2). */
export interface FakeSubscription {
  id: string; user_id: string; sku_ids: string[]; entitlement_ids: string[]; renewal_sku_ids: string[] | null;
  current_period_start: string; current_period_end: string; status: number; canceled_at: string | null;
}

/**
 * One application's Premium Apps store on a FakeRest (paid credits, src/app/purchases.ts), as Discord answers it: its
 * SKUs (GET /applications/:app/skus), its entitlements (listed by `sku_ids`, `user_id`, `before`, `after`, `limit`
 * (100), `exclude_deleted` (true by default) and `exclude_ended`: with `after`, the oldest after it first; without, the
 * newest first; one by id; POST .../consume answers 204, and 404 for one it doesn't have), and user subscriptions
 * (GET /skus/:sku/subscriptions?user_id=). `consumeFails` refuses that many consumes with a 500. Other requests return
 * undefined (the FakeRest's own handling).
 */
export class FakeStore {
  readonly applicationId: string;
  readonly skus: Array<{ id: string; type: number; name: string; application_id: string; flags: number }> = [];
  readonly entitlements = new Map<string, FakeEntitlement>();
  readonly subscriptions = new Map<string, FakeSubscription>();
  consumeFails = 0;
  constructor(applicationId: string) { this.applicationId = applicationId; }

  sku(id: string, type: number, name = `SKU ${id}`): void {
    this.skus.push({ id, type, name, application_id: this.applicationId, flags: type === 5 ? 1 << 8 : 1 << 2 });
  }

  /** Someone buys a SKU: its entitlement. */
  buy(sku: string, user: string, fields: Partial<FakeEntitlement> = {}): FakeEntitlement {
    const entitlement: FakeEntitlement = { id: snowflake(), sku_id: sku, application_id: this.applicationId, user_id: user, type: 1, deleted: false, consumed: false, starts_at: null, ends_at: null, ...fields };
    this.entitlements.set(entitlement.id, entitlement);
    return entitlement;
  }

  /** Someone subscribes to a plan SKU for the period from `start` to `end`: its subscription and entitlement. */
  subscribe(sku: string, user: string, start: Date, end: Date, fields: Partial<FakeEntitlement> = {}): { subscription: FakeSubscription; entitlement: FakeEntitlement } {
    const entitlement = this.buy(sku, user, { type: 1, starts_at: start.toISOString(), ...fields });
    const subscription: FakeSubscription = {
      id: snowflake(), user_id: user, sku_ids: [sku], entitlement_ids: [entitlement.id], renewal_sku_ids: null,
      current_period_start: start.toISOString(), current_period_end: end.toISOString(), status: 0, canceled_at: null,
    };
    this.subscriptions.set(subscription.id, subscription);
    return { subscription, entitlement };
  }

  /** A subscription's next period (Discord sends SUBSCRIPTION_UPDATE, and no entitlement event). */
  renew(subscription: FakeSubscription, end: Date): FakeSubscription {
    subscription.current_period_start = subscription.current_period_end;
    subscription.current_period_end = end.toISOString();
    return subscription;
  }

  async handle(req: RecordedRequest): Promise<FakeResponse | undefined> {
    const [path, search = ""] = req.path.split("?");
    const query = new URLSearchParams(search);
    const app = this.applicationId;
    if (req.method === "GET" && path === `/applications/${app}/skus`) return { body: this.skus };
    if (req.method === "GET" && path === `/applications/${app}/entitlements`) {
      const skus = query.get("sku_ids")?.split(",") ?? null;
      const after = query.get("after"), before = query.get("before"), user = query.get("user_id");
      const limit = Math.min(100, Number(query.get("limit") ?? 100));
      const listed = [...this.entitlements.values()]
        .filter((e) => (!skus || skus.includes(e.sku_id)) && (!user || e.user_id === user) && (!after || BigInt(e.id) > BigInt(after)) && (!before || BigInt(e.id) < BigInt(before)))
        .filter((e) => (query.get("exclude_deleted") === "false" || !e.deleted) && (query.get("exclude_ended") !== "true" || !e.ends_at || Date.parse(e.ends_at) > Date.now()))
        // As Discord: ascending from `after`; without it, newest first.
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1) * (after ? 1 : -1));
      return { body: listed.slice(0, limit) };
    }
    const one = new RegExp(`^/applications/${app}/entitlements/(\\d+)(/consume)?$`).exec(path);
    if (one) {
      const entitlement = this.entitlements.get(one[1]!);
      if (!entitlement || (entitlement.deleted && !one[2])) return { status: 404, body: { message: "Unknown Entitlement", code: 10070 } };
      if (req.method === "GET" && !one[2]) return { body: entitlement };
      if (req.method === "POST" && one[2]) {
        if (this.consumeFails > 0) {
          this.consumeFails--;
          return { status: 500, body: { message: "500: Internal Server Error", code: 0 } };
        }
        entitlement.consumed = true;
        return { status: 204 };
      }
    }
    const subscriptions = /^\/skus\/(\d+)\/subscriptions$/.exec(path);
    if (subscriptions && req.method === "GET") {
      const user = query.get("user_id");
      if (!user) return { status: 400, body: { message: "Invalid Form Body", code: 50035 } };
      return { body: [...this.subscriptions.values()].filter((s) => s.sku_ids.includes(subscriptions[1]!) && s.user_id === user) };
    }
    return undefined;
  }
}
