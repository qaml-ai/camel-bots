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
      const text = Buffer.concat(chunks).toString("utf8");
      let body: any = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {}
      const recorded: RecordedRequest = { method: req.method!, path: req.url!.replace(/^\/api\/v10/, ""), headers: req.headers, body, at: Date.now() };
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
}

/**
 * A fake gateway: HELLO on connect, READY on IDENTIFY, RESUMED (after replaying `missed`) on RESUME, acks heartbeats
 * unless `ackHeartbeats` is off. Every connection and payload is recorded.
 */
export class FakeGateway {
  readonly connections: GatewayConnection[] = [];
  readonly sessions = new Map<string, { shard: [number, number]; seq: number }>();
  heartbeatInterval = 50;
  ackHeartbeats = true;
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
      let session: string | null = null;
      ws.on("message", (raw) => {
        const payload = JSON.parse(raw.toString());
        conn.received.push(payload);
        if (payload.op === 1 && this.ackHeartbeats) conn.send({ op: 11 });
        if (payload.op === 2) {
          session = `session-${this.#nextSession++}`;
          this.sessions.set(session, { shard: payload.d.shard, seq: 0 });
          this.#live.set(session, conn);
          this.dispatch(conn, session, "READY", { session_id: session, resume_gateway_url: `${this.url}/resume`, user: { id: "999000000000000001", username: "camel", bot: true }, guilds: [] });
        }
        if (payload.op === 6) {
          const known = this.sessions.get(payload.d.session_id);
          if (!known) return conn.send({ op: 9, d: false });
          session = payload.d.session_id;
          this.#live.set(session!, conn);
          for (const m of this.missed.splice(0)) this.dispatch(conn, session!, m.t, m.d);
          this.dispatch(conn, session!, "RESUMED", null);
        }
        this.#wake();
      });
      conn.send({ op: 10, d: { heartbeat_interval: this.heartbeatInterval } });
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

  dispatch(conn: GatewayConnection, session: string, t: string, d: unknown): void {
    const s = this.sessions.get(session)!;
    s.seq++;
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
