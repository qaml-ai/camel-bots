import { createHash } from "node:crypto";
import { ApiError } from "./http.ts";

export const DEFAULT_AUTOCOMPLETE_API_ORIGIN = "https://autocomplete.dev";
export const AUTOCOMPLETE_SESSION_TIMEOUT_MS = 5_000;
export const AUTOCOMPLETE_SESSIONS_PER_MINUTE = 30;
const MAX_SESSION_TTL_SECONDS = 900;
const MAX_TOKEN_LENGTH = 16_384;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface AutocompleteConfig {
  /** Server-only HyperWrite Autocomplete API key. Never expose to browsers or logs. */
  apiKey: string;
  /** Primary configured exact frontend origin (scheme + host + optional port). */
  websiteOrigin: string;
  /** Optional additional exact configured frontend origins. */
  allowedOrigins?: readonly string[];
  /** Override for tests; defaults to https://autocomplete.dev. */
  apiOrigin?: string;
  /** Upstream request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetch?: typeof globalThis.fetch;
  /** Wall-clock milliseconds (default Date.now). */
  now?: () => number;
  /** Monotonic milliseconds for transit-time subtraction (default performance.now). */
  monotonicNow?: () => number;
}

export interface AutocompleteBrowserSession {
  token: string;
  expires_at: number;
  expires_in: number;
}

/**
 * Validate an exact browser origin: scheme, hostname and optional port, with no path, trailing slash,
 * query, fragment, credentials or wildcard. Public origins require HTTPS; HTTP is allowed only for loopback.
 */
export function normalizeAutocompleteOrigin(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("*") || trimmed.endsWith("/")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== "/" || parsed.origin !== trimmed) return null;
  if (parsed.protocol === "https:") return parsed.origin;
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) return parsed.origin;
  return null;
}

/** Read server-only Autocomplete configuration from environment variables. */
export function autocompleteConfigFromEnv(env: Record<string, string | undefined>): AutocompleteConfig | undefined {
  const apiKey = env.AUTOCOMPLETE_API_KEY?.trim();
  if (!apiKey) return undefined;

  const rawOrigins = env.AUTOCOMPLETE_WEBSITE_ORIGIN?.trim();
  const candidates = rawOrigins
    ? rawOrigins.split(",").map((entry) => entry.trim()).filter(Boolean)
    : env.PUBLIC_URL?.trim()
      ? [env.PUBLIC_URL.trim()]
      : [];
  if (!candidates.length) return undefined;

  const origins: string[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeAutocompleteOrigin(candidate);
    if (!normalized) return undefined;
    if (!origins.includes(normalized)) origins.push(normalized);
  }
  if (!origins.length) return undefined;

  const rawApiOrigin = env.AUTOCOMPLETE_API_ORIGIN?.trim();
  const apiOrigin = rawApiOrigin ? normalizeAutocompleteOrigin(rawApiOrigin) : DEFAULT_AUTOCOMPLETE_API_ORIGIN;
  if (!apiOrigin) return undefined;

  return {
    apiKey,
    websiteOrigin: origins[0]!,
    allowedOrigins: origins,
    apiOrigin,
  };
}

/** Derive a stable, opaque API-compatible user ID from an authenticated internal user ID (never an email). */
export function opaqueAutocompleteUserId(internalUserId: string): string {
  return createHash("sha256").update(internalUserId).digest("hex");
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const parsed = Number(header.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.max(1, Math.min(300, Math.ceil(parsed)));
}

/**
 * Exchange a verified server-side user identity and validated browser Origin for a short-lived
 * HyperWrite Autocomplete browser session token.
 */
export async function createAutocompleteBrowserSession(
  config: AutocompleteConfig,
  internalUserId: string,
  requestOrigin: string | null,
): Promise<AutocompleteBrowserSession> {
  const configuredOrigins = new Set<string>();
  const primary = normalizeAutocompleteOrigin(config.websiteOrigin);
  if (primary) configuredOrigins.add(primary);
  for (const entry of config.allowedOrigins ?? []) {
    const normalized = normalizeAutocompleteOrigin(entry);
    if (normalized) configuredOrigins.add(normalized);
  }
  if (!configuredOrigins.size) {
    throw new ApiError(503, "autocomplete_unavailable", "Autocomplete is not configured on this server.");
  }

  // Exact match against configured origins; send only the server-configured origin string upstream.
  const matchedOrigin = requestOrigin !== null && configuredOrigins.has(requestOrigin) ? requestOrigin : null;
  if (!matchedOrigin) {
    throw new ApiError(403, "origin_not_allowed", "Origin not allowed");
  }

  const apiOrigin = normalizeAutocompleteOrigin(config.apiOrigin ?? DEFAULT_AUTOCOMPLETE_API_ORIGIN);
  if (!apiOrigin) {
    throw new ApiError(503, "autocomplete_unavailable", "Autocomplete is not configured on this server.");
  }

  const fetcher = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? AUTOCOMPLETE_SESSION_TIMEOUT_MS;
  const now = config.now ?? Date.now;
  const monotonicNow = config.monotonicNow ?? (() => performance.now());

  const opaqueUserId = opaqueAutocompleteUserId(internalUserId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = monotonicNow();

  let response: Response;
  try {
    response = await fetcher(`${apiOrigin}/v1/browser-sessions`, {
      method: "POST",
      // Fresh upstream headers only: never forward browser Origin, cookies or Authorization.
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ user_id: opaqueUserId, origin: matchedOrigin }),
      redirect: "error",
      signal: controller.signal,
    });
  } catch {
    throw new ApiError(503, "autocomplete_unavailable", "Autocomplete is temporarily unavailable.");
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    if (response.status === 429) {
      throw new ApiError(
        429,
        "autocomplete_unavailable",
        "Autocomplete is temporarily busy. Try again shortly.",
        undefined,
        parseRetryAfterSeconds(response.headers.get("retry-after")),
      );
    }
    throw new ApiError(502, "autocomplete_unavailable", "Autocomplete is temporarily unavailable.");
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new ApiError(502, "invalid_session_response", "Autocomplete returned an invalid session.");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ApiError(502, "invalid_session_response", "Autocomplete returned an invalid session.");
  }

  const raw = parsed as Record<string, unknown>;
  const token = raw.token;
  const expiresAt = raw.expires_at;
  if (
    typeof token !== "string"
    || !token
    || token.length > MAX_TOKEN_LENGTH
    || typeof expiresAt !== "number"
    || !Number.isSafeInteger(expiresAt)
    || expiresAt <= 0
  ) {
    throw new ApiError(502, "invalid_session_response", "Autocomplete returned an invalid session.");
  }

  let expiresIn: number;
  if (Object.hasOwn(raw, "expires_in") && raw.expires_in !== undefined) {
    const rawExpiresIn = raw.expires_in;
    if (
      typeof rawExpiresIn !== "number"
      || !Number.isFinite(rawExpiresIn)
      || rawExpiresIn < 0
      || rawExpiresIn > MAX_SESSION_TTL_SECONDS
    ) {
      throw new ApiError(502, "invalid_session_response", "Autocomplete returned an invalid session.");
    }
    const transitSeconds = Math.max(0, monotonicNow() - startedAt) / 1000;
    expiresIn = rawExpiresIn - transitSeconds;
  } else {
    expiresIn = Math.min(MAX_SESSION_TTL_SECONDS, expiresAt - now() / 1000);
  }

  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new ApiError(502, "invalid_session_response", "Autocomplete returned an invalid session.");
  }

  return { token, expires_at: expiresAt, expires_in: expiresIn };
}
