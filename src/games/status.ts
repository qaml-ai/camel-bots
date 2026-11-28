import { lookup, resolveSrv } from "node:dns/promises";
import { isIP, createConnection } from "node:net";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import { HostError } from "../discord/index.ts";
import { Outbound } from "../app/outbound.ts";
import { MAX_BYTES, SourcePackets, bedrockRequest, minecraftRequest, parseBedrock, parseFivem, parseMinecraft, parseSource, parseSourcePlayers } from "./protocols.ts";
import type { GameKind, GameQuery, GameStatus } from "../types.ts";
import { limitHit } from "../ops/limit-hits.ts";

type DgramModule = typeof import("node:dgram");
const UDP_UNAVAILABLE_ERROR = "UDP game server queries are not available in this runtime";
let dgramModulePromise: Promise<DgramModule> | undefined;

async function loadDgram(): Promise<DgramModule> {
  if (!dgramModulePromise) {
    // Computed specifier keeps Workers bundlers from failing on top-level/static `node:dgram`.
    const specifier = "node:" + "dgram";
    dgramModulePromise = (import(specifier) as Promise<DgramModule>).catch(() => {
      dgramModulePromise = undefined;
      throw new HostError(UDP_UNAVAILABLE_ERROR);
    });
  }
  const mod = await dgramModulePromise;
  if (typeof mod?.createSocket !== "function") {
    throw new HostError(UDP_UNAVAILABLE_ERROR);
  }
  return mod;
}

export const GAME_LIMITS = Object.freeze({ timeoutMs: 3000, cacheMs: 45_000, cacheEntries: 1024, botPerMinute: 60, ownerPerMinute: 300, globalPerMinute: 1000, queriesPerMinute: 300, concurrent: 32 });
const PORTS: Record<GameKind, number> = { minecraft: 25565, bedrock: 19132, source: 27015, fivem: 30120 };
interface Address { address: string; family: number }
interface Target extends Address { host: string; port: number }
interface Options {
  resolve?: (host: string) => Promise<Address[]>;
  srv?: typeof resolveSrv;
  /** Test-only policy; production always uses Outbound's public-address rules. */
  policy?: Pick<Outbound, "blocked">;
  timeoutMs?: number;
  now?: () => number;
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
/** Game servers listen above the well-known ports; below them are SSH, mail, DNS and other services not ours to poke. */
const MIN_PORT = 1024;
const gamePort = (port: unknown): port is number => Number.isInteger(port) && (port as number) >= MIN_PORT && (port as number) <= 65535;
export function gameQuery(value: unknown): Required<GameQuery> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HostError("games.status needs { kind, host, port? }");
  const { kind, host, port } = value as GameQuery;
  if (!Object.hasOwn(PORTS, kind)) throw new HostError("games.status kind must be minecraft, bedrock, source or fivem");
  if (typeof host !== "string" || host.length > 253 || !host.length || host !== host.trim() || (!isIP(host) && !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?$/i.test(host))) throw new HostError("games.status host must be a hostname or IP, without a URL or port");
  if (port !== undefined && !gamePort(port)) throw new HostError(`games.status port must be ${MIN_PORT} to 65535`);
  return { kind, host: host.toLowerCase().replace(/\.$/, ""), port: port ?? PORTS[kind] };
}

/** One instance per node. Cache and in-flight queries are shared by live and preview runs. */
export class Games {
  private readonly options: Options;
  private readonly policy: Pick<Outbound, "blocked">;
  private readonly recent = new Map<string, { at: number; count: number }>();
  private readonly cache = new Map<string, { until: number; result: Promise<GameStatus> }>();
  private active = 0;
  constructor(options: Options = {}) { this.options = options; this.policy = options.policy ?? new Outbound(); }
  /** Checks every window before counting any, so a caller over its own limit spends nobody else's. */
  private take(limits: Array<[key: string, max: number]>, now: number, bot: string, owner: string) {
    for (const [key, max] of limits) {
      const old = this.recent.get(key);
      if (old && now - old.at < 60_000 && old.count >= max) {
        limitHit("games_status", bot, owner, max);
        throw new HostError("games.status rate limit exceeded; try again in a minute");
      }
    }
    for (const [key] of limits) {
      const old = this.recent.get(key);
      if (old && now - old.at < 60_000) old.count++;
      else { this.recent.delete(key); this.recent.set(key, { at: now, count: 1 }); }
    }
    // The global cap keeps live windows to about 2,000 keys; expired ones go once there are more.
    if (this.recent.size > 4096) for (const [k, v] of this.recent) if (now - v.at >= 60_000) this.recent.delete(k);
  }
  async status(bot: string, owner: string, input: unknown): Promise<GameStatus> {
    const q = gameQuery(input), now = (this.options.now ?? Date.now)();
    // Calls that hit the cache still count; bots cannot flood the bridge for free.
    this.take([["global", GAME_LIMITS.globalPerMinute], [`owner:${owner}`, GAME_LIMITS.ownerPerMinute], [`bot:${bot}`, GAME_LIMITS.botPerMinute]], now, bot, owner);
    const useSrv = q.kind === "minecraft" && (input as GameQuery).port === undefined;
    const key = JSON.stringify([q, useSrv]);
    const cached = this.cache.get(key);
    if (cached && cached.until > now) return structuredClone(await cached.result);
    if (this.active >= GAME_LIMITS.concurrent) {
      limitHit("games_status_busy", bot, owner, GAME_LIMITS.concurrent);
      throw new HostError("games.status is busy; try again shortly");
    }
    this.take([["queries", GAME_LIMITS.queriesPerMinute]], now, bot, owner);
    this.active++;
    const result = this.query(q, useSrv).finally(() => { this.active--; });
    this.cache.delete(key);
    // Cache lifetime starts at query admission (including the <=3 s query).
    this.cache.set(key, { until: now + GAME_LIMITS.cacheMs, result });
    setTimeout(() => { if (this.cache.get(key)?.result === result) this.cache.delete(key); }, GAME_LIMITS.cacheMs).unref();
    while (this.cache.size > GAME_LIMITS.cacheEntries) this.cache.delete(this.cache.keys().next().value!);
    try { return structuredClone(await result); }
    catch (error) { if (this.cache.get(key)?.result === result) this.cache.delete(key); throw error; }
  }
  private check(address: string) {
    if (this.policy.blocked(address)) throw new HostError("games.status refuses private, local or reserved addresses");
  }
  private async target(q: Required<GameQuery>, useSrv: boolean, signal: AbortSignal): Promise<Target> {
    let host = q.host, port = q.port;
    // Check every answer for the selected destination and pin it. SRV-only names need no A record.
    const resolve = async (name: string) => {
      const addresses = isIP(name) ? [{ address: name, family: isIP(name) }] : await abortable((this.options.resolve ?? (h => lookup(h, { all: true, verbatim: true })))(name), signal);
      if (!addresses.length) throw new Error("Host does not resolve");
      for (const a of addresses) this.check(a.address);
      return addresses[0];
    };

    if (q.kind === "minecraft" && useSrv && !isIP(host)) {
      let records: Awaited<ReturnType<typeof resolveSrv>> | undefined;
      try { records = await abortable((this.options.srv ?? resolveSrv)(`_minecraft._tcp.${host}`), signal); }
      catch (error) {
        if (!["ENODATA", "ENOTFOUND"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      if (records?.length) {
        const r = records.sort((a, b) => a.priority - b.priority || b.weight - a.weight)[0];
        if (!r.name || r.name === "." || !gamePort(r.port)) throw new Error("Invalid Minecraft SRV record");
        host = r.name.replace(/\.$/, ""); port = r.port;
      }
    }
    const address = await resolve(host);
    return { ...address, host: q.host, port };
  }
  private async query(q: Required<GameQuery>, useSrv: boolean): Promise<GameStatus> {
    const start = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Game query timed out")), Math.min(this.options.timeoutMs ?? 3000, 3000));
    const signal = controller.signal;
    try {
      const target = await this.target(q, useSrv, signal);
      let result: GameStatus;
      if (q.kind === "minecraft") result = await this.minecraft(target, signal);
      else if (q.kind === "bedrock") {
        const nonce = randomBytes(8);
        result = parseBedrock(await this.udp(target, bedrockRequest(nonce), signal, false), nonce);
      } else if (q.kind === "source") {
        result = parseSource(await this.udp(target, Buffer.concat([Buffer.from("ffffffff54", "hex"), Buffer.from("Source Engine Query\0")]), signal, true));
        // Optional names get at most 500 ms and cannot turn a successful INFO into offline.
        const playerSignal = AbortSignal.any([signal, AbortSignal.timeout(500)]);
        try { result.players.sample = parseSourcePlayers(await this.udp(target, Buffer.from("ffffffff55ffffffff", "hex"), playerSignal, true)); } catch { /* info is enough */ }
      } else {
        const [info, players] = await Promise.all([this.http(target, "/info.json", signal), this.http(target, "/players.json", signal)]);
        result = parseFivem(info, players);
      }
      return { ...result, latencyMs: Math.round(performance.now() - start) };
    } catch (error) {
      if (error instanceof HostError) throw error;
      return { online: false, players: { online: 0, max: 0 }, latencyMs: Math.round(performance.now() - start) };
    } finally { clearTimeout(timer); controller.abort(); }
  }
  private minecraft(target: Target, signal: AbortSignal): Promise<GameStatus> {
    this.check(target.address); signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      // A literal address pins the connection; DNS cannot change between validation and connect.
      const socket = createConnection({ host: target.address, family: target.family, port: target.port, signal });
      let buffer = Buffer.alloc(0);
      socket.once("connect", () => socket.write(minecraftRequest(target.host, target.port)));
      socket.on("data", chunk => {
        try {
          if (buffer.length + chunk.length > MAX_BYTES) throw new Error("Minecraft response too large");
          buffer = Buffer.concat([buffer, chunk]);
          const result = parseMinecraft(buffer);
          if (result) { resolve(result); socket.destroy(); }
        } catch (error) { reject(error); socket.destroy(); }
      });
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Minecraft connection closed")));
    });
  }
  private async udp(target: Target, payload: Buffer, signal: AbortSignal, source: boolean): Promise<Buffer> {
    this.check(target.address); signal.throwIfAborted();
    const { createSocket } = await loadDgram();
    signal.throwIfAborted();
    let socket: ReturnType<DgramModule["createSocket"]>;
    try {
      socket = createSocket(target.family === 6 ? "udp6" : "udp4");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/not implemented|unenv|not available/i.test(msg)) {
        throw new HostError(UDP_UNAVAILABLE_ERROR);
      }
      throw error;
    }
    return new Promise((resolve, reject) => {
      let done = false, challenged = false, bytes = 0;
      let packets = new SourcePackets();
      const finish = (error?: unknown, value?: Buffer) => {
        if (done) return; done = true;
        signal.removeEventListener("abort", abort);
        socket.close();
        if (error) reject(error); else resolve(value!);
      };
      const abort = () => finish(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      socket.on("error", finish);
      // Connected UDP accepts only the checked peer and pins every send, including challenges.
      socket.connect(target.port, target.address, () => socket.send(payload, error => { if (error) finish(error); }));
      socket.on("message", message => {
        try {
          bytes += message.length;
          if (bytes > MAX_BYTES) throw new Error("Game response too large");
          const response = source ? packets.add(message) : message;
          if (!response) return;
          if (source && response[4] === 0x41) {
            if (challenged || response.length !== 9) throw new Error("Invalid Source challenge");
            challenged = true; packets = new SourcePackets();
            const request = payload[4] === 0x55 ? payload.subarray(0, 5) : payload;
            socket.send(Buffer.concat([request, response.subarray(5)]), error => { if (error) finish(error); });
          } else finish(undefined, response);
        } catch (error) { finish(error); }
      });
    });
  }
  private http(target: Target, path: string, signal: AbortSignal): Promise<unknown> {
    this.check(target.address); signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const req = request({ hostname: target.address, family: target.family, port: target.port, path, method: "GET", signal,
        agent: false, headers: { host: `${isIP(target.host) === 6 ? `[${target.host}]` : target.host}:${target.port}`, accept: "application/json" } }, response => {
        if (response.statusCode !== 200) { req.destroy(new Error("FiveM returned non-200")); return; }
        let size = 0; const chunks: Buffer[] = [];
        response.on("data", (b: Buffer) => { size += b.length; if (size > MAX_BYTES) req.destroy(new Error("FiveM response too large")); else chunks.push(b); });
        response.on("error", reject);
        response.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); } });
      });
      req.on("error", reject); req.end();
    });
  }
}
