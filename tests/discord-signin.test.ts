import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshClient, signinClientFromEnv } from "../src/api/discord-signin.ts";
const old = { clientId: "123", clientSecret: "old-test" };
const next = { clientId: "456", clientSecret: "new-test" };
test("separate sign-in requires a complete pair", () => {
  assert.equal(signinClientFromEnv({}), undefined);
  assert.throws(() => signinClientFromEnv({ DISCORD_SIGNIN_CLIENT_ID: "456" }));
  assert.throws(() => signinClientFromEnv({ DISCORD_SIGNIN_CLIENT_SECRET: "test" }));
  assert.throws(() => signinClientFromEnv({ DISCORD_SIGNIN_CLIENT_ID: "bad", DISCORD_SIGNIN_CLIENT_SECRET: "test" }));
  assert.deepEqual(signinClientFromEnv({ DISCORD_SIGNIN_CLIENT_ID: "456", DISCORD_SIGNIN_CLIENT_SECRET: "new-test" }), next);
});
test("refresh stays bound to the issuing app across migration", () => {
  assert.equal(refreshClient(next, old), old);
  assert.equal(refreshClient(next, old, "123"), old);
  assert.equal(refreshClient(next, old, "456"), next);
  assert.equal(refreshClient(next, old, "789"), null);
  assert.equal(refreshClient(old, undefined), old);
  assert.equal(refreshClient(old, undefined, "456"), null);
});

test("Auth refresh sends the issuing credentials and preserves the session", async t => {
  const { Auth } = await import("../src/api/auth.ts");
  let sealed = "", writes = 0;
  const forms: URLSearchParams[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    forms.push(new URLSearchParams(String(init.body)));
    return Response.json({ access_token: "updated", refresh_token: "rotated", expires_in: 3600 });
  });
  const auth = new Auth({ ...next, legacyClient: old, publicUrl: "https://example.test", sessionSecret: "test-session-secret-that-is-long-enough", db: {
    query: async (sql: string, args: unknown[]) => {
      assert.equal(args[0], "unchanged-session");
      if (sql.startsWith("select discord_tokens")) return { rows: [{ discord_tokens: sealed }] };
      assert.match(sql, /^update sessions set discord_tokens/);
      sealed = args[1] as string; writes++; return { rows: [] };
    },
  } as any });
  const session = { id: "unchanged-session", user: { id: "same-discord-user", name: "Test", avatarUrl: null } };
  for (const issuer of [undefined, old.clientId, next.clientId]) {
    sealed = (auth as any).encrypt({ access: "expired", refresh: "old-refresh", expiresAt: 0, clientId: issuer });
    assert.equal(await auth.accessToken(session), "updated");
    const expected = issuer === next.clientId ? next : old;
    assert.equal(forms.at(-1)!.get("client_id"), expected.clientId);
    assert.equal(forms.at(-1)!.get("client_secret"), expected.clientSecret);
    assert.equal((auth as any).decrypt(sealed).clientId, expected.clientId);
  }
  assert.equal(writes, 3);
  sealed = (auth as any).encrypt({ access: "expired", refresh: "old-refresh", expiresAt: 0, clientId: "unknown" });
  await assert.rejects(auth.accessToken(session), /Sign in again/);
  assert.equal(forms.length, 3, "unknown issuers never send a refresh with another client's credentials");
});
