/**
 * A bot's secrets in one event (ctx.secrets; the store is src/app/bot-secrets.ts). Their values never enter the
 * sandbox: the bot gets a stand-in for each, `camel-secret-<NAME>-<random>`, new every event, and ctx.fetch puts the
 * value in its place on the way out, in the URL, a header or the body (and in Basic credentials, which it encodes when
 * they come plain, `Basic id:secret`, as the sandbox has no btoa). Anything else the bot does with a stand-in (a reply,
 * a log, a row, ctx.ai) shows the stand-in, never the value.
 *
 * What comes back is cleaned too: a value in a response's body or headers, or in a fetch's error, is replaced by
 * `[hidden: secret NAME]` before the bot sees it, so an API that echoes a key back can't hand it to the bot's code.
 *
 * Values are opened only for a fetch that carries a stand-in, and only those it carries, or for an HMAC keyed with one
 * (ctx.crypto.hmac, which returns the digest alone), with host policy on every request.
 */

import { secretHostMatches } from "../shared/secret-hosts.ts";
import { randomBytes } from "node:crypto";
import type { BotHost } from "../types.ts";

/** The host's side of a bot's secrets: their names, and the values of some (a name not set is missing from those). */
export type SecretsHost = NonNullable<BotHost["secrets"]>;

const STAND_IN = /camel-secret-([A-Z][A-Z0-9_]*)-([0-9a-f]{24})/g;
const HAS_STAND_IN = /camel-secret-[A-Z][A-Z0-9_]*-[0-9a-f]{24}/;
const BASIC = /^(\s*basic\s+)([A-Za-z0-9+/=_-]+)(\s*)$/i;
/** Basic credentials not yet in base64: a colon is never in base64. */
const PLAIN_BASIC = /^(\s*basic\s+)(.*:.*)$/i;

/** Whether a bundled script may read ctx.secrets: it names `secrets` somewhere. Saves a lookup for every other bot. */
export const usesSecrets = (script: string) => /\bsecrets\b/.test(script);

export class EventSecrets {
  readonly #host: SecretsHost;
  /** This event's stand-ins: stand-in → name. */
  readonly #names = new Map<string, string>();
  /** Values seen this event, only for response redaction; never reused to fill a request. */
  readonly #values = new Map<string, Set<string>>();

  #remember(name: string, value: string) {
    const values = this.#values.get(name) ?? new Set<string>();
    values.add(value);
    this.#values.set(name, values);
  }

  constructor(host: SecretsHost) {
    this.#host = host;
  }

  /** The names, each with a new stand-in: what ctx.secrets holds. */
  async load(): Promise<Record<string, string>> {
    const standIns = Object.fromEntries((await this.#host.names()).map(name => [name, `camel-secret-${name}-${randomBytes(12).toString("hex")}`]));
    for (const [name, standIn] of Object.entries(standIns)) this.#names.set(standIn, name);
    return standIns;
  }

  /** The names of this event's stand-ins in `text`. */
  #found(text: string, into: Set<string>) {
    for (const match of text.matchAll(STAND_IN)) {
      const name = this.#names.get(match[0]);
      if (name) into.add(name);
    }
  }

  /**
   * A header's Basic credentials holding a stand-in, as text (else null): written plain (`Basic id:secret`, which
   * ctx.fetch encodes: the sandbox has no btoa), or in base64.
   */
  #basic(value: string): { decoded: string; before: string; after: string } | null {
    const plain = PLAIN_BASIC.exec(value);
    if (plain) return HAS_STAND_IN.test(plain[2]!) ? { decoded: plain[2]!, before: plain[1]!, after: "" } : null;
    const match = BASIC.exec(value);
    if (!match) return null;
    const decoded = Buffer.from(match[2]!, "base64").toString("utf8");
    return HAS_STAND_IN.test(decoded) ? { decoded, before: match[1]!, after: match[3]! } : null;
  }

  #fill(text: string, values: Record<string, { value: string }>): string {
    return text.replace(STAND_IN, standIn => {
      const name = this.#names.get(standIn);
      return name && values[name] ? values[name]!.value : standIn;
    });
  }

  /**
   * A request with each of this event's stand-ins in it replaced by its value. A stand-in whose secret was removed
   * since the event began is an error naming it.
   */
  async fill(request: { url: string; headers?: Record<string, string>; body?: string }): Promise<{ url: string; headers?: Record<string, string>; body?: string }> {
    if (!this.#names.size) return request;
    const wanted = new Set<string>();
    this.#found(request.url, wanted);
    if (request.body !== undefined) this.#found(request.body, wanted);
    for (const value of Object.values(request.headers ?? {})) {
      this.#found(value, wanted);
      const basic = this.#basic(value);
      if (basic) this.#found(basic.decoded, wanted);
    }
    if (!wanted.size) return request;
    const parsedUrl = new URL(request.url);
    const outsidePathQuery = new Set<string>();
    this.#found(request.url.match(/^\s*[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i)?.[1] ?? "", outsidePathQuery);
    this.#found(parsedUrl.hash, outsidePathQuery);
    if (outsidePathQuery.size) throw new Error("Secrets may be used only in URL paths or queries, not in the hostname, credentials or fragment");
    const hostname = parsedUrl.hostname;
    const bodyNames = new Set<string>();
    if (request.body !== undefined) this.#found(request.body, bodyNames);
    const opened = this.#host.load ? await this.#host.load([...wanted]) : Object.fromEntries(
      Object.entries(await this.#host.values([...wanted])).map(([name, value]) => [name, { value, hosts: null, inBody: false, shared: false }]));
    const checkHost = (name: string, hostname: string) => {
      const secret = opened[name];
      if (!secret) throw new Error(`The secret ${name} isn't set any more: its owner removed it on the bot's page`);
      if (secret.hosts === null && !secret.shared) return;
      if (!secret.hosts?.length) throw new Error(`secret ${name} has no hosts; its owner must add its hosts in Settings → Secrets before using it in ctx.fetch${secret.shared ? " on a shared bot" : ""}`);
      if (!secret.hosts.some(rule => secretHostMatches(hostname, rule))) throw new Error(`secret ${name} is only for ${secret.hosts.join(", ")}`);
    };
    for (const name of wanted) {
      checkHost(name, hostname);
      if (bodyNames.has(name) && !opened[name]!.inBody) throw new Error(`secret ${name} is not allowed in the request body; its owner must enable Allow in request body in Settings → Secrets`);
      this.#remember(name, opened[name]!.value);
    }
    const headers = request.headers && Object.fromEntries(Object.entries(request.headers).map(([key, value]) => {
      const basic = this.#basic(value);
      return [key, basic ? `${basic.before}${Buffer.from(this.#fill(basic.decoded, opened), "utf8").toString("base64")}${basic.after}` : this.#fill(value, opened)];
    }));
    const url = this.#fill(request.url, opened);
    for (const name of wanted) checkHost(name, new URL(url).hostname);
    return { url, ...(headers ? { headers } : {}), ...(request.body !== undefined ? { body: this.#fill(request.body, opened) } : {}) };
  }

  /**
   * An HMAC key (ctx.crypto.hmac): a stand-in of this event, on its own, is its secret's value, which stays here (only
   * the digest goes back). Other text is the key as it is; a stand-in inside other text is refused, never half filled.
   */
  async key(text: string): Promise<string> {
    const name = this.#names.get(text);
    if (!name) {
      if (HAS_STAND_IN.test(text)) throw new Error("A secret's stand-in is a key only on its own: pass ctx.secrets.NAME as the key, nothing added");
      return text;
    }
    {
      const opened = await this.#host.values([name]);
      if (opened[name] === undefined) throw new Error(`The secret ${name} isn't set any more: its owner removed it on the bot's page`);
      this.#remember(name, opened[name]);
      return opened[name];
    }
  }

  /** `text` with every value opened this event (as it is, and URL-encoded) replaced by `[hidden: secret NAME]`. */
  hide(text: string): string {
    let hidden = text;
    for (const [name, values] of this.#values) for (const value of values) {
      // A value this short would hide ordinary text; the store refuses one under 4 characters.
      if (value.length < 4) continue;
      for (const form of new Set([value, encodeURIComponent(value)])) hidden = hidden.split(form).join(`[hidden: secret ${name}]`);
    }
    return hidden;
  }

  /**
   * `bytes` with every UTF-8 occurrence (raw and URL-encoded) of values opened this event replaced by UTF-8
   * `[hidden: secret NAME]`, preserving all surrounding binary bytes untouched.
   */
  hideBytes(bytes: Uint8Array): Uint8Array {
    if (!this.#values.size || !bytes.byteLength) return bytes;
    let current: Buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let changed = false;
    for (const [name, values] of this.#values) {
      const replacement = Buffer.from(`[hidden: secret ${name}]`, "utf8");
      for (const value of values) {
        // Match `hide()`'s exact length and encoding-variant rules.
        if (value.length < 4) continue;
        for (const form of new Set([value, encodeURIComponent(value)])) {
          const needle = Buffer.from(form, "utf8");
          let at = current.indexOf(needle);
          if (at === -1) continue;
          const parts: Uint8Array[] = [];
          let from = 0;
          while (at !== -1) {
            if (at > from) parts.push(current.subarray(from, at));
            parts.push(replacement);
            from = at + needle.length;
            at = current.indexOf(needle, from);
          }
          if (from < current.length) parts.push(current.subarray(from));
          current = Buffer.concat(parts);
          changed = true;
        }
      }
    }
    return changed ? new Uint8Array(current.buffer, current.byteOffset, current.byteLength) : bytes;
  }

  /** Whether any value has been opened this event (so there is something to hide). */
  get opened(): boolean {
    return this.#values.size > 0;
  }
}
