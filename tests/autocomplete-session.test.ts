import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import {
  AUTOCOMPLETE_SESSIONS_PER_MINUTE,
  autocompleteConfigFromEnv,
  createAutocompleteBrowserSession,
  normalizeAutocompleteOrigin,
  opaqueAutocompleteUserId,
  type AutocompleteConfig,
} from "../src/api/autocomplete.ts";

const SESSION = { id: "sess_1", user: { id: "300000000000000001", name: "rowan", avatarUrl: null } };

function makeApi(options: {
  session?: typeof SESSION | null;
  autocomplete?: AutocompleteConfig;
  publicUrl?: string;
  publicAliases?: string[];
  now?: () => number;
} = {}) {
  const publicUrl = options.publicUrl ?? "https://bots.camelai.com";
  const config = {
    auth: {
      session: async () => (options.session === undefined ? SESSION : options.session),
    },
    bots: {},
    ideas: {},
    directory: {},
    publicUrl,
    ...(options.publicAliases ? { publicAliases: options.publicAliases } : {}),
    discord: { clientId: "1", clientSecret: "s" },
    ...(options.now ? { now: options.now } : {}),
    ...(options.autocomplete ? { autocomplete: options.autocomplete } : {}),
  } as unknown as ApiConfig;
  const handle = createApi(config);
  const postSession = (headers: Record<string, string> = {}, body?: unknown, baseUrl = publicUrl) =>
    handle(
      new Request(`${baseUrl}/api/autocomplete-session`, {
        method: "POST",
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  return { postSession };
}

test("normalizeAutocompleteOrigin accepts exact HTTPS and loopback HTTP origins only", () => {
  assert.equal(normalizeAutocompleteOrigin("https://bots.camelai.com"), "https://bots.camelai.com");
  assert.equal(normalizeAutocompleteOrigin("https://bots.camelai.com:8443"), "https://bots.camelai.com:8443");
  assert.equal(normalizeAutocompleteOrigin("http://localhost:5178"), "http://localhost:5178");
  assert.equal(normalizeAutocompleteOrigin("http://127.0.0.1:5178"), "http://127.0.0.1:5178");
  assert.equal(normalizeAutocompleteOrigin("http://[::1]:5178"), "http://[::1]:5178");

  assert.equal(normalizeAutocompleteOrigin("http://bots.camelai.com"), null);
  assert.equal(normalizeAutocompleteOrigin("https://bots.camelai.com/"), null);
  assert.equal(normalizeAutocompleteOrigin("https://bots.camelai.com/chat"), null);
  assert.equal(normalizeAutocompleteOrigin("https://bots.camelai.com?a=1"), null);
  assert.equal(normalizeAutocompleteOrigin("https://bots.camelai.com#frag"), null);
  assert.equal(normalizeAutocompleteOrigin("https://*.camelai.com"), null);
  assert.equal(normalizeAutocompleteOrigin("https://user:pass@bots.camelai.com"), null);
  assert.equal(normalizeAutocompleteOrigin(""), null);
});

test("autocompleteConfigFromEnv parses env safely and rejects malformed origins", () => {
  assert.equal(autocompleteConfigFromEnv({}), undefined);
  assert.equal(autocompleteConfigFromEnv({ AUTOCOMPLETE_API_KEY: "test-key" }), undefined);

  const single = autocompleteConfigFromEnv({
    AUTOCOMPLETE_API_KEY: "test-key",
    AUTOCOMPLETE_WEBSITE_ORIGIN: "http://localhost:5178",
  });
  assert.deepEqual(single, {
    apiKey: "test-key",
    websiteOrigin: "http://localhost:5178",
    allowedOrigins: ["http://localhost:5178"],
    apiOrigin: "https://autocomplete.dev",
  });

  const fallback = autocompleteConfigFromEnv({
    AUTOCOMPLETE_API_KEY: "test-key",
    PUBLIC_URL: "https://bots.camelai.com",
  });
  assert.equal(fallback?.websiteOrigin, "https://bots.camelai.com");

  const multi = autocompleteConfigFromEnv({
    AUTOCOMPLETE_API_KEY: "test-key",
    AUTOCOMPLETE_WEBSITE_ORIGIN: "https://bots.camelai.com, https://bots-next.camelai.com",
  });
  assert.deepEqual(multi?.allowedOrigins, ["https://bots.camelai.com", "https://bots-next.camelai.com"]);

  assert.equal(
    autocompleteConfigFromEnv({
      AUTOCOMPLETE_API_KEY: "test-key",
      AUTOCOMPLETE_WEBSITE_ORIGIN: "https://bots.camelai.com/",
    }),
    undefined,
  );
});

test("opaqueAutocompleteUserId returns a stable SHA-256 hex digest", () => {
  const digest = opaqueAutocompleteUserId("300000000000000001");
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, opaqueAutocompleteUserId("300000000000000001"));
  assert.notEqual(digest, opaqueAutocompleteUserId("300000000000000002"));
});

test("POST /api/autocomplete-session rejects signed-out callers with 401 and no-store", async () => {
  let called = 0;
  const { postSession } = makeApi({
    session: null,
    autocomplete: {
      apiKey: "test-server-key",
      websiteOrigin: "https://bots.camelai.com",
      fetch: async () => {
        called++;
        return new Response("{}");
      },
    },
  });

  const res = (await postSession({ "x-requested-with": "fetch", origin: "https://bots.camelai.com" }))!;
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(called, 0);
});

test("POST /api/autocomplete-session enforces CSRF, exact Origin, and configured status", async () => {
  let called = 0;
  const baseAutocomplete: AutocompleteConfig = {
    apiKey: "test-server-key",
    websiteOrigin: "https://bots.camelai.com",
    fetch: async () => {
      called++;
      return new Response("{}");
    },
  };

  const { postSession } = makeApi({ autocomplete: baseAutocomplete });

  const noCsrf = (await postSession({ origin: "https://bots.camelai.com" }))!;
  assert.equal(noCsrf.status, 403);

  const wrongOrigin = (await postSession({ "x-requested-with": "fetch", origin: "https://evil.example" }))!;
  assert.equal(wrongOrigin.status, 403);

  const missingOrigin = (await postSession({ "x-requested-with": "fetch" }))!;
  assert.equal(missingOrigin.status, 403);
  assert.equal((await missingOrigin.json() as { error: { code: string } }).error.code, "origin_not_allowed");
  assert.equal(called, 0);

  const unconfigured = makeApi({ autocomplete: undefined });
  const unavailable = (await unconfigured.postSession({ "x-requested-with": "fetch", origin: "https://bots.camelai.com" }))!;
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.deepEqual(await unavailable.json(), { enabled: false });

  // Signed-out callers still get 401 even when autocomplete is not configured.
  const unconfiguredSignedOut = makeApi({ session: null, autocomplete: undefined });
  const denied = (await unconfiguredSignedOut.postSession({ "x-requested-with": "fetch", origin: "https://bots.camelai.com" }))!;
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("cache-control"), "no-store");
});

test("POST /api/autocomplete-session mints session with fresh upstream headers, opaque user_id, and transit-adjusted expires_in", async () => {
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  let clockTicks = 0;

  const { postSession } = makeApi({
    autocomplete: {
      apiKey: "test-server-key",
      websiteOrigin: "https://bots.camelai.com",
      monotonicNow: () => (clockTicks++ === 0 ? 1_000 : 1_250),
      fetch: async (input, init) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(
          JSON.stringify({
            token: "hw_browser_token_123",
            expires_at: 1_900_000_000,
            expires_in: 600,
            extra_secret: "must-not-leak",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  });

  const res = (await postSession(
    {
      "x-requested-with": "fetch",
      origin: "https://bots.camelai.com",
      cookie: "__Host-camel_session=sensitive-cookie",
      authorization: "Bearer browser-auth-should-not-forward",
      "content-type": "application/json",
    },
    { user_id: "spoofed-user", origin: "https://evil.example" },
  ))!;

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");

  const payload = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(payload).sort(), ["expires_at", "expires_in", "token"]);
  assert.equal(payload.token, "hw_browser_token_123");
  assert.equal(payload.expires_at, 1_900_000_000);
  assert.equal(payload.expires_in, 599.75);

  assert.equal(capturedUrl, "https://autocomplete.dev/v1/browser-sessions");
  assert.equal(capturedInit?.method, "POST");
  assert.equal(capturedInit?.redirect, "error");
  const upstreamHeaders = new Headers(capturedInit?.headers);
  assert.equal(upstreamHeaders.get("authorization"), "Bearer test-server-key");
  assert.equal(upstreamHeaders.get("content-type"), "application/json");
  assert.equal(upstreamHeaders.get("origin"), null);
  assert.equal(upstreamHeaders.get("cookie"), null);
  assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
    user_id: opaqueAutocompleteUserId(SESSION.user.id),
    origin: "https://bots.camelai.com",
  });
});

test("createAutocompleteBrowserSession handles upstream 429, invalid responses, and timeouts safely", async () => {
  await assert.rejects(
    createAutocompleteBrowserSession(
      {
        apiKey: "test-server-key",
        websiteOrigin: "http://localhost:5178",
        fetch: async () => new Response("rate limit details with secret", { status: 429, headers: { "retry-after": "15" } }),
      },
      "user-1",
      "http://localhost:5178",
    ),
    (err: unknown) => {
      const apiErr = err as { status: number; code: string; retryAfter?: number; message: string };
      assert.equal(apiErr.status, 429);
      assert.equal(apiErr.code, "autocomplete_unavailable");
      assert.equal(apiErr.retryAfter, 15);
      assert.ok(!apiErr.message.includes("secret"));
      return true;
    },
  );

  await assert.rejects(
    createAutocompleteBrowserSession(
      {
        apiKey: "test-server-key",
        websiteOrigin: "http://localhost:5178",
        fetch: async () => new Response(JSON.stringify({ token: "", expires_at: 100, expires_in: 60 }), { status: 200 }),
      },
      "user-1",
      "http://localhost:5178",
    ),
    (err: unknown) => (err as { status: number; code: string }).status === 502 && (err as { code: string }).code === "invalid_session_response",
  );

  await assert.rejects(
    createAutocompleteBrowserSession(
      {
        apiKey: "test-server-key",
        websiteOrigin: "http://localhost:5178",
        timeoutMs: 25,
        fetch: async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      },
      "user-1",
      "http://localhost:5178",
    ),
    (err: unknown) => (err as { status: number; code: string }).status === 503 && (err as { code: string }).code === "autocomplete_unavailable",
  );
});

test("POST /api/autocomplete-session enforces per-user rate limiting", async () => {
  const fixedNow = 1_800_000_000_000;
  const { postSession } = makeApi({
    now: () => fixedNow,
    autocomplete: {
      apiKey: "test-server-key",
      websiteOrigin: "https://bots.camelai.com",
      fetch: async () =>
        new Response(JSON.stringify({ token: "tok", expires_at: 1_900_000_000, expires_in: 300 }), { status: 200 }),
    },
  });

  for (let i = 0; i < AUTOCOMPLETE_SESSIONS_PER_MINUTE; i++) {
    const res = (await postSession({ "x-requested-with": "fetch", origin: "https://bots.camelai.com" }))!;
    assert.equal(res.status, 200);
  }
  const limited = (await postSession({ "x-requested-with": "fetch", origin: "https://bots.camelai.com" }))!;
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
});

test("POST /api/autocomplete-session accepts bots-next.camelai.com across CSRF and exact-origin checks", async () => {
  const wranglerRaw = readFileSync(new URL("../cloudflare-worker/wrangler.jsonc", import.meta.url), "utf8");
  const match = /"AUTOCOMPLETE_WEBSITE_ORIGIN"\s*:\s*"([^"]+)"/.exec(wranglerRaw);
  assert.ok(match, "wrangler.jsonc should declare AUTOCOMPLETE_WEBSITE_ORIGIN");
  const parsedConfig = autocompleteConfigFromEnv({
    AUTOCOMPLETE_API_KEY: "test-server-key",
    AUTOCOMPLETE_WEBSITE_ORIGIN: match[1],
  });
  assert.deepEqual(parsedConfig?.allowedOrigins, [
    "https://bots.camelai.com",
    "https://bots-next.camelai.com",
  ]);

  const forwardedOrigins: string[] = [];
  const { postSession } = makeApi({
    publicUrl: "https://bots.camelai.com",
    publicAliases: ["https://bots-next.camelai.com"],
    autocomplete: {
      ...parsedConfig!,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { origin: string };
        forwardedOrigins.push(body.origin);
        return new Response(
          JSON.stringify({ token: "hw_tok", expires_at: 1_900_000_000, expires_in: 300 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  });

  const nextRes = (await postSession(
    { "x-requested-with": "fetch", origin: "https://bots-next.camelai.com" },
    undefined,
    "https://bots-next.camelai.com",
  ))!;
  assert.equal(nextRes.status, 200);
  assert.equal(nextRes.headers.get("cache-control"), "no-store");

  const primaryRes = (await postSession({
    "x-requested-with": "fetch",
    origin: "https://bots.camelai.com",
  }))!;
  assert.equal(primaryRes.status, 200);
  assert.deepEqual(forwardedOrigins, [
    "https://bots-next.camelai.com",
    "https://bots.camelai.com",
  ]);

  // Unlisted origin still fails CSRF; alias omitted from AUTOCOMPLETE_WEBSITE_ORIGIN still fails exact-origin check.
  const evilRes = (await postSession({ "x-requested-with": "fetch", origin: "https://evil.example" }))!;
  assert.equal(evilRes.status, 403);
  assert.equal((await evilRes.json() as { error: { code: string } }).error.code, "csrf");

  const primaryOnly = makeApi({
    publicUrl: "https://bots.camelai.com",
    publicAliases: ["https://bots-next.camelai.com"],
    autocomplete: {
      apiKey: "test-server-key",
      websiteOrigin: "https://bots.camelai.com",
    },
  });
  const notAllowedRes = (await primaryOnly.postSession(
    { "x-requested-with": "fetch", origin: "https://bots-next.camelai.com" },
    undefined,
    "https://bots-next.camelai.com",
  ))!;
  assert.equal(notAllowedRes.status, 403);
  assert.equal((await notAllowedRes.json() as { error: { code: string } }).error.code, "origin_not_allowed");
});
