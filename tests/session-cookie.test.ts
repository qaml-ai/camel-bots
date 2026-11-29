import assert from "node:assert/strict";
import { test } from "node:test";
import { Auth, SESSION_COOKIE } from "../src/api/auth.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import type { Db } from "../src/db.ts";

const legacyName = "camel_session";
const origin = "https://bots.example";

function fixture() {
  const sessions = new Map([
    ["old-session", { id: "old-user", name: "Old", avatar_url: null }],
    ["new-session", { id: "new-user", name: "New", avatar_url: null }],
  ]);
  const read: string[] = [], deleted: string[] = [];
  const auth = new Auth({
    publicUrl: origin, clientId: "test", clientSecret: "test", sessionSecret: "test-session-secret-at-least-32-characters",
    db: { query: async (sql: string, values: string[]) => {
      const id = values[0]!;
      if (sql.startsWith("delete from sessions")) {
        deleted.push(id);
        sessions.delete(id);
        return { rows: [], rowCount: 1 };
      }
      read.push(id);
      const user = sessions.get(id);
      return { rows: user ? [{ ...user, seen_day: null }] : [] };
    } } as unknown as Db,
  });
  const cookie = (name: string, session: string) => `${name}=${auth.seal(session)}`;
  const request = (header?: string) => new Request(origin, { headers: header ? { cookie: header } : {} });
  return { auth, sessions, read, deleted, cookie, request };
}

test("sessions read the host cookie first and retain legacy sign-ins during the transition", async () => {
  const { auth, read, cookie, request } = fixture();
  assert.equal(SESSION_COOKIE, "__Host-camel_session");
  assert.equal((await auth.session(request(cookie(legacyName, "old-session"))))?.user.id, "old-user");
  assert.equal((await auth.session(request(cookie(SESSION_COOKIE, "new-session"))))?.user.id, "new-user");
  for (const header of [
    `${cookie(legacyName, "old-session")}; ${cookie(SESSION_COOKIE, "new-session")}`,
    `${cookie(SESSION_COOKIE, "new-session")}; ${cookie(legacyName, "old-session")}`,
  ]) assert.equal((await auth.session(request(header)))?.user.id, "new-user");
  assert.equal(await auth.session(request(`${cookie(legacyName, "old-session")}; ${SESSION_COOKIE}=invalid`)), null);
  assert.equal(await auth.session(request(`${cookie(legacyName, "old-session")}; ${SESSION_COOKIE}=`)), null);
  assert.equal(await auth.session(request(`${cookie(legacyName, "old-session")}; ${SESSION_COOKIE}=%GG`)), null);
  // Expired, deleted and banned sessions are still refused by the same database lookup.
  assert.equal(await auth.session(request(cookie(legacyName, "absent-session"))), null);
  assert.equal(await auth.session(new Request(origin, { headers: { authorization: "Bearer an-oauth-token" } })), null);
  assert.deepEqual(read, ["old-session", "new-session", "new-session", "new-session", "absent-session"]);
});

test("the next response moves the signed value to the host cookie and clears the old cookie without database work", async () => {
  const { auth, read, cookie, request } = fixture();
  const old = cookie(legacyName, "old-session");
  const before = new Response("image", { headers: { "cache-control": "public, max-age=31536000", "content-type": "image/png" } });
  const response = auth.migrateSessionCookie(request(old), before);
  assert.deepEqual(response.headers.getSetCookie(), [
    auth.cookie(auth.seal("old-session"), 2_592_000),
    "camel_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
  ]);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(auth.migrateSessionCookie(request(old), response), response, "outer response wrappers are idempotent");
  assert.equal(await response.text(), "image");
  assert.deepEqual(read, []);
  assert.match(auth.cookie("signed", 10), /^__Host-camel_session=signed; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=10$/);
  assert.equal(auth.cookie("signed", 10).includes("Domain="), false);
});

test("migration never replaces a new cookie or resurrects a sign-out, and keeps other response cookies", () => {
  const { auth, cookie, request } = fixture();
  const old = cookie(legacyName, "old-session");
  const cleared = "camel_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
  for (const value of [auth.seal("new-session"), ""]) {
    const next = auth.cookie(value, value ? 2_592_000 : 0);
    const response = new Response(null, { status: 302, headers: { location: "/", "set-cookie": next } });
    response.headers.append("set-cookie", "other=one; Path=/");
    response.headers.append("set-cookie", "another=two; Path=/");
    const migrated = auth.migrateSessionCookie(request(old), response);
    assert.deepEqual(migrated.headers.getSetCookie(), [next, "other=one; Path=/", "another=two; Path=/", cleared]);
    assert.equal(migrated.headers.get("location"), "/");
    assert.equal(migrated.status, 302);
  }
  for (const hostValue of [auth.seal("new-session"), "invalid", "", "%GG"]) {
    const migrated = auth.migrateSessionCookie(request(`${old}; ${SESSION_COOKIE}=${hostValue}`), new Response(null, { status: 204 }));
    assert.deepEqual(migrated.headers.getSetCookie(), [cleared]);
  }
  assert.deepEqual(auth.migrateSessionCookie(request(`${legacyName}=invalid`), new Response()).headers.getSetCookie(), [cleared]);
  assert.deepEqual(auth.migrateSessionCookie(request(`${legacyName}=%GG`), new Response()).headers.getSetCookie(), [cleared]);
  const untouched = new Response();
  assert.equal(auth.migrateSessionCookie(request(), untouched), untouched);
});

test("logout revokes the selected session through either cookie name and clears both names on the response", async () => {
  for (const name of [legacyName, SESSION_COOKIE]) {
    const { auth, deleted, cookie, request } = fixture();
    const req = request(cookie(name, "old-session"));
    const response = auth.migrateSessionCookie(req, new Response(null, { status: 204, headers: { "set-cookie": await auth.logout(req) } }));
    assert.deepEqual(deleted, ["old-session"]);
    assert.ok(response.headers.getSetCookie().includes(auth.cookie("", 0)));
    assert.equal(response.headers.getSetCookie().some(line => line.startsWith(`${SESSION_COOKIE}=`) && !line.includes("Max-Age=0")), false);
    assert.equal(await auth.session(req), null);
    if (name === legacyName) assert.ok(response.headers.getSetCookie().some(line => line.startsWith("camel_session=;") && line.endsWith("Max-Age=0")));
  }
});

test("API errors and logout migrate legacy cookies through the real response boundary", async () => {
  const { auth, deleted, cookie } = fixture();
  const api = createApi({ auth, bots: {}, publicUrl: origin, discord: { clientId: "test", clientSecret: "test" } } as ApiConfig);
  const old = cookie(legacyName, "old-session");
  const missing = await api(new Request(`${origin}/api/does-not-exist`, { headers: { cookie: old } }));
  assert.equal(missing?.status, 404);
  assert.deepEqual(missing?.headers.getSetCookie(), [auth.cookie(auth.seal("old-session"), 2_592_000),
    "camel_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"]);

  const logout = await api(new Request(`${origin}/auth/logout`, { method: "POST", headers: {
    cookie: old, origin, "x-requested-with": "fetch",
  } }));
  assert.equal(logout?.status, 204);
  assert.deepEqual(logout?.headers.getSetCookie(), [auth.cookie("", 0), "camel_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"]);
  assert.deepEqual(deleted, ["old-session"]);
});
