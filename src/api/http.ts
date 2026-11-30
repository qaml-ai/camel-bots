import type { z } from "zod";
import type { CreatorPlatform } from "../shared/creators.ts";

import type { TierResource } from "../shared/paywall.ts";
import type { PaidTier, PlanTier } from "../shared/tiers.ts";

export interface TierLimitDetail {
  resource: TierResource;
  tier: PlanTier;
  requiredTier: PaidTier | null;
  limit: number;
  current: number;
}

/** An error the API answers with: `{ error: { code, message } }` and its status. */
export class ApiError extends Error {
  readonly tierLimit?: TierLimitDetail;
  readonly status: number;
  readonly code: string;
  /** What is wrong with a draft, for draft_invalid. */
  readonly problems?: Array<{ file?: string; line?: number; message: string }>;
  /** A 429's or 503's whole seconds until asking again works: the Retry-After header and `error.retryAfter`. */
  readonly retryAfter?: number;
  readonly retryAfterMs?: number;
  /** A 400 field_invalid: the page Field's name whose value was refused. */
  readonly field?: string;
  details?: { count: number; limit: number; adds: number; scope?: "all" | "others" };
  readonly profile?: { platform: CreatorPlatform; handle: string; url: string };
  constructor(status: number, code: string, message: string, problems?: Array<{ file?: string; line?: number; message: string }>, retryAfter?: number, profile?: ApiError["profile"]) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (problems) this.problems = problems;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
    if (profile) this.profile = profile;
  }
}

/** Text made safe inside HTML (its pages and emails). */
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]!);

export const notFound = (what = "Not found") => new ApiError(404, "not_found", what);
export const badRequest = (message: string, code = "invalid_request") => new ApiError(400, code, message);
/** A 429 that says when to ask again: `seconds`, rounded up, at least 1. */
export const tooMany = (code: string, message: string, seconds: number) => new ApiError(429, code, message, undefined, Math.max(1, Math.ceil(seconds)));

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export const errorResponse = (error: ApiError) => json(
  { error: { code: error.code, message: error.message, ...error.details, ...(error.tierLimit ? error.tierLimit : {}), ...(error.problems ? { problems: error.problems } : {}), ...(error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {}), ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}), ...(error.profile ? { profile: error.profile } : {}), ...(error.field ? { field: error.field } : {}) } },
  error.status, error.retryAfter !== undefined ? { "retry-after": String(error.retryAfter) } : {},
);

/** A request's JSON body, checked against `schema`; a bad one is a 400 naming the first problem. */
export async function body<S extends z.ZodType>(request: Request, schema: S,
  invalid?: (issue: z.ZodIssue, value: unknown) => ApiError | undefined): Promise<z.infer<S>> {
  let value: unknown;
  try { value = await request.json(); } catch { throw badRequest("The body must be JSON"); }
  return parseBody(value, schema, invalid);
}

/** Read a request body into a `Uint8Array` without buffering more than `maxBytes`, including chunked bodies. */
export async function readBodyBytes(request: Request, maxBytes: number, code = "body_too_large"): Promise<Uint8Array> {
  const tooLarge = () => new ApiError(413, code, `The body must be at most ${maxBytes} bytes. Send a smaller request.`);
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > maxBytes) throw tooLarge();
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxBytes) {
          void reader.cancel().catch(() => {});
          throw tooLarge();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Read a small public request without buffering more than its byte limit, including chunked bodies. */
export async function bodyLimited<S extends z.ZodType>(request: Request, schema: S, maxBytes: number): Promise<z.infer<S>> {
  const bytes = await readBodyBytes(request, maxBytes);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw badRequest("The body must be JSON"); }
  return parseBody(value, schema);
}

function parseBody<S extends z.ZodType>(value: unknown, schema: S,
  invalid?: (issue: z.ZodIssue, value: unknown) => ApiError | undefined): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalid?.(issue, value) ?? badRequest(`${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`);
  }
  return parsed.data;
}

/**
 * Spaces and tabs off the ends of a cookie's name or value, as browsers send them: never other whitespace (below).
 * A loop, not a regex: `[ \t]+$` takes quadratic time on a long run of spaces, which anyone can send.
 */
function ows(text: string): string {
  let start = 0, end = text.length;
  while (start < end && (text[start] === " " || text[start] === "\t")) start++;
  while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return text.slice(start, end);
}

/**
 * The request's cookies by name. Any site under the same domain can set cookies here, so: a value that isn't valid
 * percent-encoding is left out rather than failing the request (at a sign-in callback, an error page would keep the
 * address's code there for someone to copy); and only spaces and tabs are trimmed, so a name such as
 * "\u00a0__Host-camel_rblx", which a browser doesn't hold to the `__Host-` rules, is never read as that cookie.
 */
export function cookies(request: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("="), name = at < 0 ? "" : ows(part.slice(0, at));
    if (!name) continue;
    try { out[name] = decodeURIComponent(ows(part.slice(at + 1))); } catch { /* left out */ }
  }
  return out;
}

export type Params = Record<string, string>;
export interface Route<C> {
  method: string;
  /** `/api/bots/:id/files/*path`: `:name` is one segment, `*name` the rest. */
  path: string;
  handler: (request: Request, params: Params, context: C) => Promise<Response>;
}

/** Routes matched in order; params decoded. */
export function matcher<C>(routes: Route<C>[]) {
  const compiled = routes.map(route => {
    const names: string[] = [];
    const pattern = route.path.split("/").map(part => {
      if (part.startsWith(":")) { names.push(part.slice(1)); return "([^/]+)"; }
      if (part.startsWith("*")) { names.push(part.slice(1)); return "(.+)"; }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }).join("/");
    return { route, names, regex: new RegExp(`^${pattern}$`) };
  });
  return (method: string, path: string): { route: Route<C>; params: Params } | { allowed: string[] } | null => {
    const allowed: string[] = [];
    for (const { route, names, regex } of compiled) {
      const match = regex.exec(path);
      if (!match) continue;
      if (route.method !== method) { allowed.push(route.method); continue; }
      const params: Params = {};
      try { names.forEach((name, index) => { params[name] = decodeURIComponent(match[index + 1]); }); }
      catch { return null; }
      return { route, params };
    }
    return allowed.length ? { allowed } : null;
  };
}
