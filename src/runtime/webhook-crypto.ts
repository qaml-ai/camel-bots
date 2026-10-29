/**
 * ctx.crypto: HMAC and a constant-time comparison, for checking webhooks' signatures (src/app/webhooks.ts). A key may be
 * a ctx.secrets stand-in, which the host turns into its value (src/runtime/secrets.ts): only the digest goes back.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const ALGORITHMS = new Set(["sha1", "sha256", "sha512"]);

/** Text (UTF-8) or bytes, as the prelude sends them: a Uint8Array crosses as `{ $bytes }` in base64. */
function bytes(value: unknown): Buffer {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (value && typeof value === "object" && "$bytes" in value && typeof value.$bytes === "string") return Buffer.from(value.$bytes, "base64");
  throw new TypeError("Crypto input must be text or Uint8Array");
}

export function safeEqual(a: unknown, b: unknown): boolean {
  const left = bytes(a), right = bytes(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * One event's HMACs, each fed in parts: a tool call's arguments are at most 128 KB (SANDBOX_LIMITS.argumentBytes), a
 * webhook's body 256 KB. `key` turns a text key into the key itself (a secret's stand-in into its value).
 */
export class HmacCalls {
  readonly #active = new Map<string, { hash: ReturnType<typeof createHmac>; size: number }>();
  readonly #key: (text: string) => Promise<string>;

  constructor(key: (text: string) => Promise<string> = async text => text) {
    this.#key = key;
  }

  async call(args: Record<string, unknown>): Promise<string | null> {
    if (typeof args.id !== "string" || args.id.length > 64) throw new TypeError("Invalid HMAC id");
    if (args.algorithm !== undefined) {
      if (typeof args.algorithm !== "string" || !ALGORITHMS.has(args.algorithm)) throw new TypeError("HMAC algorithm must be sha1, sha256 or sha512");
      if (this.#active.size >= 4 || this.#active.has(args.id)) throw new TypeError("At most four HMAC operations at once");
      const key = typeof args.key === "string" ? Buffer.from(await this.#key(args.key), "utf8") : bytes(args.key);
      this.#active.set(args.id, { hash: createHmac(args.algorithm, key), size: 0 });
      return null;
    }
    const state = this.#active.get(args.id);
    if (!state) throw new TypeError("Unknown HMAC operation");
    if (args.finish === true) {
      this.#active.delete(args.id);
      return state.hash.digest("hex");
    }
    const data = bytes(args.data);
    state.size += data.length;
    if (state.size > 1024 * 1024) {
      this.#active.delete(args.id);
      throw new TypeError("HMAC data exceeds 1 MB");
    }
    state.hash.update(data);
    return null;
  }
}
