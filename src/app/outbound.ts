import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { HostError } from "../discord/index.ts";
import { DiscordHeldError, discordRoom, noteDiscordResponse } from "../discord/invalid-requests.ts";
import { FILE_LIMITS } from "../discord/files.ts";
import type { FetchHosts } from "../ops/fetch-hosts.ts";
import { unionWindows } from "../shared/time-windows.ts";

/**
 * `ctx.fetch`'s outbound policy (camelRun's src/outbound.ts, small): https only, to the public internet. The host name
 * is resolved here, every address it resolves to is checked, and the connection goes to the checked address (the
 * request's `lookup` returns it), so DNS rebinding cannot swap in an internal one. No redirects are followed (a 3xx is
 * the bot's to read), each request has a deadline and a response size cap (text 1 MiB, as the bot reads it; a file as
 * big as a message may attach, held by the host, never in the sandbox), and each bot a rate of requests and of bytes.
 */
export interface OutboundPolicy {
  /** Handle a local GET in process, or return undefined to use the network. */
  localGet?: (url: URL) => Promise<Response> | undefined;
  /** Node-local ctx.fetch rollup; never stores request or response payloads. */
  fetchHosts?: FetchHosts;
  /** http:// as well (tests and development only). */
  allowHttp?: boolean;
  /** Ranges reachable despite the built-in blocks, e.g. 127.0.0.1/32 for a test server. */
  allow?: string[];
  /** Resolves host names; the system resolver by default. */
  resolve?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  timeoutMs?: number;
  /** A body read as text (textBody): the bot gets it as a string. */
  maxResponseBytes?: number;
  /** A body that isn't text: a file the host keeps for the event (FILE_LIMITS.bytes, what a message may attach). */
  maxFileBytes?: number;
  maxRequestBytes?: number;
  /** Requests per bot per minute, on this node. */
  perMinute?: number;
  /** Response bytes per bot per minute, on this node: 200 MiB. */
  perMinuteBytes?: number;
  /** Optional Web Fetch transport (used on Cloudflare Workers where `node:http`'s `options.lookup` is unsupported). */
  fetch?: typeof globalThis.fetch;
}

// Loopback, unspecified, private, CGNAT, link-local (the cloud metadata endpoints), protocol assignments,
// documentation, benchmarking, 6to4 relay, multicast and reserved; for IPv6 also unique local, site-local and Teredo.
const BLOCKED_V4 = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
  "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"];
const BLOCKED_V6 = ["::/96", "64:ff9b:1::/48", "100::/64", "2001::/32", "2001:db8::/32", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8"];

type Cidr = { bytes: Uint8Array; prefix: number };

/** An address as bytes: 4 for IPv4, 16 for IPv6; undefined when it is neither. */
export function addressBytes(address: string): Uint8Array | undefined {
  const version = isIP(address);
  if (version === 4) return Uint8Array.from(address.split(".").map(Number));
  if (version !== 6) return undefined;
  let text = address.toLowerCase().split("%")[0];
  let tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = dotted[2].split(".").map(Number);
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    text = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = text.split("::");
  const groups = (part: string | undefined) => part ? part.split(":").map(group => parseInt(group, 16)) : [];
  const left = groups(halves[0]), right = groups(halves[1]);
  const zeros = halves.length > 1 ? 8 - tail.length - left.length - right.length : 0;
  const all = [...left, ...Array(Math.max(0, zeros)).fill(0), ...right, ...tail];
  if (all.length !== 8) return undefined;
  const bytes = new Uint8Array(16);
  all.forEach((group, index) => { bytes[index * 2] = group >> 8; bytes[index * 2 + 1] = group & 0xff; });
  return bytes;
}

function cidr(text: string): Cidr {
  const [address, bits] = text.trim().split("/");
  const bytes = addressBytes(address);
  const prefix = bits === undefined ? (bytes?.length ?? 0) * 8 : Number(bits);
  if (!bytes || !Number.isInteger(prefix) || prefix < 0 || prefix > bytes.length * 8) throw new Error(`Invalid CIDR ${text}`);
  return { bytes, prefix };
}

function within(bytes: Uint8Array, range: Cidr) {
  if (bytes.length !== range.bytes.length) return false;
  for (let bit = 0; bit < range.prefix; bit += 8) {
    const mask = range.prefix - bit >= 8 ? 0xff : (0xff << (8 - (range.prefix - bit))) & 0xff;
    if ((bytes[bit / 8] & mask) !== (range.bytes[bit / 8] & mask)) return false;
  }
  return true;
}

/** Content types read as text: text/*, JSON, XML, JavaScript, forms, YAML, CSV, NDJSON (any +json or +xml) and SVG. */
const TEXT_TYPE = /^(text\/[\w.+-]+|application\/([\w.-]+\+)?(json|xml|javascript|ecmascript|x-www-form-urlencoded|yaml|x-yaml|csv|graphql|x-ndjson)|image\/svg\+xml)$/i;

/** A response's body as text, or null when it isn't text: its type says so, or (without one) it isn't UTF-8. */
export function textBody(contentType: string | undefined, body: Buffer): string | null {
  const type = contentType?.split(";")[0]?.trim();
  if (type) return TEXT_TYPE.test(type) ? body.toString("utf8") : null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { return null; }
}

const BUILT_IN = [...BLOCKED_V4, ...BLOCKED_V6].map(cidr);
const MAPPED = cidr("::ffff:0:0/96"), NAT64 = cidr("64:ff9b::/96"), SIX_TO_FOUR = cidr("2002::/16");
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

/** The host's own refusal, not the service's failure: fetch_hosts leaves it out, or counts the answer it cut short. */
/** Discord's API hosts (discord.com, discordapp.com and theirs: canary., ptb.), not its CDN (cdn.discordapp.com). */
const DISCORD_API = /^(?!cdn\.|media\.)(?:[a-z0-9-]+\.)*(?:discord|discordapp)\.com\.?$/i;

class Refused extends HostError {
  readonly response?: { status: number; contentType?: string };
  constructor(message: string, response?: { status: number; contentType?: string }) {
    super(message);
    this.response = response;
  }
}

export class Outbound {
  private readonly fetchHosts?: FetchHosts;
  private readonly allowHttp: boolean;
  private readonly allow: Cidr[];
  private readonly resolve: NonNullable<OutboundPolicy["resolve"]>;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxFileBytes: number;
  private readonly maxRequestBytes: number;
  private readonly perMinute: number;
  private readonly perMinuteBytes: number;
  private readonly localGet?: OutboundPolicy["localGet"];
  private readonly fetchImpl?: typeof globalThis.fetch;
  private readonly recent = new Map<string, number[]>();
  /** Each bot's responses in the last minute: when, and how many bytes. */
  private readonly received = new Map<string, Array<{ at: number; bytes: number }>>();

  constructor(policy: OutboundPolicy = {}) {
    this.fetchHosts = policy.fetchHosts;
    this.allowHttp = !!policy.allowHttp;
    this.allow = (policy.allow ?? []).map(cidr);
    this.resolve = policy.resolve ?? (hostname => dnsLookup(hostname, { all: true, verbatim: true }));
    this.timeoutMs = policy.timeoutMs ?? 10_000;
    this.maxResponseBytes = policy.maxResponseBytes ?? 1024 * 1024;
    this.maxFileBytes = policy.maxFileBytes ?? FILE_LIMITS.bytes;
    this.maxRequestBytes = policy.maxRequestBytes ?? 1024 * 1024;
    this.perMinute = policy.perMinute ?? 60;
    this.perMinuteBytes = policy.perMinuteBytes ?? 200 * 1024 * 1024;
    this.localGet = policy.localGet;
    this.fetchImpl = policy.fetch;
  }

  /** Why `address` may not be reached, or undefined when it may. */
  blocked(address: string): string | undefined {
    const bytes = addressBytes(address);
    if (!bytes) return "not an IP address";
    if (this.allow.some(range => within(bytes, range))) return undefined;
    if (BUILT_IN.some(range => within(bytes, range))) return "a private, local or reserved address";
    // An IPv6 address that carries an IPv4 one (mapped, NAT64, 6to4) reaches that.
    const inner = bytes.length === 16 && (within(bytes, MAPPED) || within(bytes, NAT64)) ? bytes.slice(12) : bytes.length === 16 && within(bytes, SIX_TO_FOUR) ? bytes.slice(2, 6) : undefined;
    return inner ? this.blocked(inner.join(".")) : undefined;
  }

  /** `bot`'s requests in the last minute (as `windows` of a SendLimiter: for the store of a bot's windows across processes). */
  windows(bot: string, now = Date.now()): Record<string, number[]> {
    const recent = (this.recent.get(bot) ?? []).filter(at => at > now - 60_000);
    return recent.length ? { [bot]: recent } : {};
  }

  /** The store's timestamps for these bots joined to this process's (unionWindows: a multiset, in order, within the minute). */
  merge(windows: Record<string, number[]>, now = Date.now()): void {
    for (const [bot, theirs] of Object.entries(windows)) {
      const joined = unionWindows(this.recent.get(bot) ?? [], theirs, now - 60_000);
      if (joined.length) this.recent.set(bot, joined); else this.recent.delete(bot);
    }
  }

  /** One of `bot`'s requests this minute, or false past `perMinute`: ctx.fetch's, and renderSvg's avatar downloads. */
  takeRequest(bot: string): boolean {
    const now = Date.now();
    const recent = (this.recent.get(bot) ?? []).filter(at => at > now - 60_000);
    if (recent.length >= this.perMinute) return false;
    recent.push(now);
    this.recent.set(bot, recent);
    if (this.recent.size > 10_000) for (const [key, times] of this.recent) if (!times.some(at => at > now - 60_000)) this.recent.delete(key);
    return true;
  }

  private take(bot: string) {
    if (!this.takeRequest(bot)) throw new Refused(`fetch is limited to ${this.perMinute} requests a minute per bot`);
    const now = Date.now();
    const received = (this.received.get(bot) ?? []).filter(entry => entry.at > now - 60_000);
    if (received.length) this.received.set(bot, received); else this.received.delete(bot);
    const bytes = received.reduce((sum, entry) => sum + entry.bytes, 0);
    if (bytes >= this.perMinuteBytes) throw new Refused(`fetch is limited to ${this.perMinuteBytes / 1024 / 1024} MiB a minute per bot`);
    return this.perMinuteBytes - bytes;
  }

  private count(bot: string, bytes: number) {
    if (!bytes) return;
    const received = this.received.get(bot) ?? [];
    received.push({ at: Date.now(), bytes });
    this.received.set(bot, received);
  }

  /**
   * BotHost.fetch for `bot`. Refusals and failures are HostErrors: the bot's to catch. A body that isn't text (textBody)
   * comes as `bytes`: read as text, a picture was mangled, and grew past the sandbox's 1 MiB tool result (#362). Text is
   * 1 MiB at most (maxResponseBytes); bytes maxFileBytes, or `maxBytes` when less (the room the event's files have).
   */
  async fetch(bot: string, input: string, init: { method?: string; headers?: Record<string, string>; body?: string; maxBytes?: number } = {}): Promise<{ status: number; headers: Record<string, string>; body: string; bytes?: Uint8Array }> {
    const maxBytes = Math.min(init.maxBytes ?? Infinity, this.maxFileBytes);
    const response = await this.fetchBytes(bot, input, { ...init, maxBytes, maxTextBytes: this.maxResponseBytes });
    const text = textBody(response.headers["content-type"], response.body);
    if (text !== null && response.body.byteLength > this.maxResponseBytes) throw new HostError(`The response is over ${this.maxResponseBytes} bytes of text`);
    return text === null ? { ...response, body: "", bytes: new Uint8Array(response.body.buffer, response.body.byteOffset, response.body.byteLength) } : { ...response, body: text };
  }

  /**
   * As fetch, its body as the bytes it was (a picture, a file), within `maxBytes` (default the policy's). `bot` is whose
   * rate it counts against (camel-builder's save_file: `builder:<owner>`). A response whose type says it is text stops at
   * `maxTextBytes` when that is less.
   */
  async fetchBytes(bot: string, input: string, init: { method?: string; headers?: Record<string, string>; body?: string; maxBytes?: number; maxTextBytes?: number } = {}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
    const at = new Date();
    const accept = Object.entries(init.headers ?? {}).find(([name]) => name.toLowerCase() === "accept")?.[1];
    try {
      const response = await this.requestBytes(bot, input, init);
      this.fetchHosts?.record(bot, input, { status: response.status, contentType: response.headers["content-type"], accept }, at);
      return response;
    } catch (error) {
      if (!(error instanceof Refused)) this.fetchHosts?.record(bot, input, {}, at);
      else if (error.response) this.fetchHosts?.record(bot, input, { ...error.response, accept }, at);
      throw error;
    }
  }

  private async requestBytes(bot: string, input: string, init: { method?: string; headers?: Record<string, string>; body?: string; maxBytes?: number; maxTextBytes?: number }): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
    const maxBytes = init.maxBytes ?? this.maxResponseBytes;
    let url: URL;
    try { url = new URL(input); } catch { throw new Refused(`Invalid URL: ${String(input).slice(0, 200)}`); }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && this.allowHttp)) throw new Refused(`Only https:// URLs are allowed, not ${url.protocol}//`);
    if (url.username || url.password) throw new Refused("URLs may not carry credentials");
    const method = (init.method ?? "GET").toUpperCase();
    if (!METHODS.has(method)) throw new Refused(`fetch takes ${[...METHODS].join(", ")}`);
    const body = init.body === undefined ? undefined : Buffer.from(init.body);
    if (body && body.byteLength > this.maxRequestBytes) throw new Refused(`A request body is at most ${this.maxRequestBytes} bytes`);
    const allowance = this.take(bot);
    // Keep the same byte limits and accounting for signed preview files as for network responses.
    const local = method === "GET" ? this.localGet?.(url) : undefined;
    if (local) return this.requestViaFetch(bot, url, method, {}, undefined, maxBytes, init.maxTextBytes, allowance, null, local);
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    // Discord's API answers from this node's address too: its refusals count against Discord's limit on it, so they
    // count in the guard (src/discord/invalid-requests.ts) as the bot's, and wait for it. The route names no path (a
    // webhook's has its token).
    const discord = DISCORD_API.test(host) ? `ctx.fetch ${method} ${host.toLowerCase()}` : null;
    if (discord) {
      try { discordRoom(discord, bot, false); }
      catch (error) { throw error instanceof DiscordHeldError ? new Refused(error.message) : error; }
    }
    let addresses: Array<{ address: string; family: number }>;
    if (isIP(host)) addresses = [{ address: host, family: isIP(host) }];
    else {
      try { addresses = await this.resolve(host); } catch { throw new HostError(`${host} does not resolve`); }
      if (!addresses.length) throw new HostError(`${host} does not resolve`);
    }
    for (const { address } of addresses) {
      const reason = this.blocked(address);
      if (reason) throw new HostError(`${host} ${isIP(host) ? "is" : `resolves to ${address},`} ${reason}`);
    }
    // The connection goes to the address checked above, whatever the name resolves to by then.
    // IPv4 when the host has it: our tasks have no IPv6 route.
    const pinned = addresses.find(({ family }) => family === 4) ?? addresses[0];
    // Answers later, never within the call: a connect that fails at once (no route to an IPv6 address) would otherwise
    // emit its error before the request listens to the socket, an uncaught exception that stops the node.
    const lookup: LookupFunction = (_hostname, options, callback) => setImmediate(() => {
      if (options.all) (callback as (error: null, addresses: Array<{ address: string; family: number }>) => void)(null, [pinned]);
      else callback(null, pinned.address, pinned.family);
    });
    const headers: Record<string, string> = { ...init.headers, ...(body ? { "content-length": String(body.byteLength) } : {}) };
    if (this.fetchImpl) {
      return this.requestViaFetch(bot, url, method, headers, body, maxBytes, init.maxTextBytes, allowance, discord);
    }
    let size = 0;
    return new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
      // Rejects, then closes quietly: once the response has begun, request.destroy(error) emits the error nowhere it is
      // listened for, an uncaught exception that stops the node (a body over the cap, or trickling past the deadline).
      const fail = (error: Error) => {
        clearTimeout(deadline);
        reject(error instanceof HostError ? error : new HostError(`fetch failed: ${error.message}`));
        request.destroy();
      };
      const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { method, headers, lookup, timeout: this.timeoutMs }, (response: IncomingMessage) => {
        const type = response.headers["content-type"]?.split(";")[0]?.trim();
        const answer = { status: response.statusCode ?? 0, contentType: response.headers["content-type"] };
        const scope = response.headers["x-ratelimit-scope"];
        if (discord) noteDiscordResponse(answer.status, typeof scope === "string" ? scope : null, discord, bot);
        const cap = type && init.maxTextBytes !== undefined && TEXT_TYPE.test(type) ? Math.min(init.maxTextBytes, maxBytes) : maxBytes;
        const declared = Number(response.headers["content-length"]);
        // A length it says is too big fails before its bytes come; one it hides fails as they pass the cap.
        if (declared > cap) return fail(new Refused(`The response is over ${cap} bytes (it is ${declared})`, answer));
        if (declared > allowance) return fail(new Refused(`fetch is limited to ${this.perMinuteBytes / 1024 / 1024} MiB a minute per bot`, answer));
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > cap) return fail(new Refused(`The response is over ${cap} bytes`, answer));
          if (size > allowance) return fail(new Refused(`fetch is limited to ${this.perMinuteBytes / 1024 / 1024} MiB a minute per bot`, answer));
          chunks.push(chunk);
        });
        response.on("end", () => {
          clearTimeout(deadline);
          const flat: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) flat[name] = Array.isArray(value) ? value.join(", ") : value;
          resolve({ status: response.statusCode ?? 0, headers: flat, body: Buffer.concat(chunks) });
        });
        response.on("error", fail);
      });
      // The whole exchange, not only idle time: a slow trickle ends too.
      const deadline = setTimeout(() => fail(new HostError(`No complete response within ${this.timeoutMs} ms`)), this.timeoutMs);
      request.on("timeout", () => fail(new HostError(`No response within ${this.timeoutMs} ms`)));
      request.on("error", fail);
      request.end(body);
    }).finally(() => this.count(bot, size));
  }

  private async requestViaFetch(
    bot: string,
    url: URL,
    method: string,
    headers: Record<string, string>,
    body: Buffer | undefined,
    maxBytes: number,
    maxTextBytes: number | undefined,
    allowance: number,
    discord: string | null,
    local?: Promise<Response>,
  ): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
    let size = 0;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new HostError(`No complete response within ${this.timeoutMs} ms`)), this.timeoutMs);
    try {
      let response: Response;
      try {
        response = local ? await local : await this.fetchImpl!(url.toString(), {
          method,
          headers,
          ...(body !== undefined && method !== "GET" && method !== "HEAD" ? { body: new Uint8Array(body) } : {}),
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted && controller.signal.reason instanceof HostError) throw controller.signal.reason;
        throw error instanceof HostError ? error : new HostError(`fetch failed: ${(error as Error).message}`);
      }
      const flat: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        flat[name.toLowerCase()] = value;
      });
      const contentType = flat["content-type"];
      const type = contentType?.split(";")[0]?.trim();
      const answer = { status: response.status, contentType };
      if (discord) noteDiscordResponse(answer.status, flat["x-ratelimit-scope"] ?? null, discord, bot);
      const cap = type && maxTextBytes !== undefined && TEXT_TYPE.test(type) ? Math.min(maxTextBytes, maxBytes) : maxBytes;
      const declared = Number(flat["content-length"]);
      if (declared > cap) {
        await response.body?.cancel().catch(() => {});
        throw new Refused(`The response is over ${cap} bytes (it is ${declared})`, answer);
      }
      if (declared > allowance) {
        await response.body?.cancel().catch(() => {});
        throw new Refused(`fetch is limited to ${this.perMinuteBytes / 1024 / 1024} MiB a minute per bot`, answer);
      }
      const chunks: Uint8Array[] = [];
      if (response.body) {
        const reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            size += value.byteLength;
            if (size > cap) {
              await reader.cancel().catch(() => {});
              throw new Refused(`The response is over ${cap} bytes`, answer);
            }
            if (size > allowance) {
              await reader.cancel().catch(() => {});
              throw new Refused(`fetch is limited to ${this.perMinuteBytes / 1024 / 1024} MiB a minute per bot`, answer);
            }
            chunks.push(value);
          }
        } catch (error) {
          if (controller.signal.aborted && controller.signal.reason instanceof HostError) throw controller.signal.reason;
          throw error instanceof HostError ? error : new HostError(`fetch failed: ${(error as Error).message}`);
        }
      }
      return { status: response.status, headers: flat, body: Buffer.concat(chunks) };
    } finally {
      clearTimeout(timer);
      this.count(bot, size);
    }
  }
}
