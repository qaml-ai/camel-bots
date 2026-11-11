import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi } from "../src/api/api.ts";
import type { Auth, Session } from "../src/api/auth.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { ApiError } from "../src/api/http.ts";

const origin = "https://example.test", guild = "100000000000000001", bot = "b0123456789abcdef";
const session: Session = { id: "session", user: { id: "300000000000000001", name: "Owner", avatarUrl: null } };
const guarded: Array<[string, string, unknown?]> = [
  ["GET", "/api/guilds"], ["GET", `/api/guilds/${guild}/channels`],
  ["PUT", `/api/bots/${bot}/preview/server`, { guild: null }],
  ["POST", `/api/bots/${bot}/bindings`, { guildId: guild, allChannels: true }],
];

function fixture(configured = true) {
  const state = { tokens: 0, asks: 0, source: "discord" as "discord" | "accessToken", error: null as Error | null };
  const auth = {
    session: async () => session,
    accessToken: async () => { state.tokens++; if (state.source === "accessToken" && state.error) throw state.error; return "fake"; },
    discord: async () => {
      state.asks++;
      if (state.error) throw state.error;
      return [{ id: guild, name: "Managed", icon: null, permissions: "32" }, { id: "100000000000000002", name: "Member", icon: null, permissions: "0" }];
    },
  } as unknown as Auth;
  const access = new GuildAccess({ db: {} as any, auth });
  const api = createApi({ publicUrl: origin, auth, guildAccess: configured ? access : undefined,
    bots: { setPageAuthorizer() {}, worked: async () => {}, channels: async () => [] },
    directory: { isInstalled: async () => true },
    serverCopies: { source: async () => ({ kind: "made-up", chosen: true }), choices: async () => [] },
  } as any);
  const request = async (method: string, path: string, input?: unknown) => {
    const response = (await api(new Request(`${origin}${path}`, { method,
      headers: { "content-type": "application/json", "x-requested-with": "fetch", origin },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    })))!;
    return { status: response.status, value: await response.json(), retryAfter: response.headers.get("retry-after") };
  };
  return { state, request };
}

test("managed routes preserve discord_required with GuildAccess and with the direct fallback", async () => {
  for (const configured of [true, false]) {
    const f = fixture(configured);
    f.state.source = "accessToken";
    f.state.error = new ApiError(403, "discord_required", "This account signed in with a password: sign in with Discord to use your Discord servers");
    for (const route of guarded) {
      const response = await f.request(...route);
      assert.equal(response.status, 403, route[1]);
      assert.deepEqual(response.value.error, { code: "discord_required", message: f.state.error.message });
    }
    // GET already keeps the preview source when listing Discord servers fails.
    const preview = await f.request("GET", `/api/bots/${bot}/preview/server`);
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.value, { copying: null, madeUpChosen: true, choices: [] });
    assert.equal(f.state.asks, 0);
  }
});

test("managed routes retain their guild projection and do not cache successful Discord reads", async () => {
  for (const configured of [true, false]) {
    const f = fixture(configured);
    for (let i = 0; i < 2; i++) {
      const response = await f.request("GET", "/api/guilds");
      assert.equal(response.status, 200);
      assert.deepEqual(response.value, [{ id: guild, name: "Managed", iconUrl: null, canManage: true, botInstalled: true }]);
    }
    assert.equal(f.state.asks, 2);
  }
});

test("a revoked session looping GET /api/guilds asks Discord once per 30 seconds", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = fixture();
  f.state.error = new ApiError(401, "unauthenticated", "Discord no longer accepts this sign-in: sign in again");
  for (let i = 0; i < 10; i++) {
    const response = await f.request("GET", "/api/guilds");
    assert.equal(response.status, 401); assert.equal(response.value.error.code, "unauthenticated");
  }
  assert.equal(f.state.asks, 1);
  now += 29_999;
  assert.equal((await f.request("GET", "/api/guilds")).status, 401);
  assert.equal(f.state.asks, 1);
  now += 1_001;
  assert.equal((await f.request("GET", "/api/guilds")).status, 401);
  assert.equal(f.state.asks, 2);
});

test("managed routes share access-token failures and retain 401/429/503 codes and Retry-After", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const [status, code, seconds] of [[401, "discord_refused", 30], [429, "rate_limited", 7], [503, "discord_unavailable", 7]] as const) {
    const f = fixture(); f.state.source = "accessToken";
    f.state.error = new ApiError(status, code, "Discord refused", undefined, 7);
    const check = async () => {
      for (const route of guarded) {
        const response = await f.request(...route);
        assert.equal(response.status, status, route[1]);
        assert.deepEqual(response.value.error, { code, message: "Discord refused", retryAfter: 7 });
        assert.equal(response.retryAfter, "7");
      }
    };
    await check();
    now += seconds * 1000 - 1;
    await check();
    assert.equal(f.state.tokens, 1); assert.equal(f.state.asks, 0);
    now++;
    await check();
    assert.equal(f.state.tokens, 2); assert.equal(f.state.asks, 0);
  }
  const f = fixture(); f.state.source = "accessToken"; f.state.error = new Error("offline");
  for (const route of guarded) {
    const response = await f.request(...route);
    assert.equal(response.status, 503); assert.equal(response.value.error.code, "discord_unavailable");
    assert.equal(response.retryAfter, "5");
  }
  assert.equal(f.state.tokens, 1); assert.equal(f.state.asks, 0);
});
