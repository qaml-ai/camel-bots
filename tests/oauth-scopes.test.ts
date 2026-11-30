import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { Auth } from "../src/api/auth.ts";
import { OAuth } from "../src/api/oauth.ts";
import { OAuthCounts } from "../src/api/oauth-counts.ts";
import { testDatabase } from "./storage-helpers.ts";

const ORIGIN = "https://bots.example", CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";
const { pool } = await testDatabase();
const db = pool();
const person = { id: "pw_scope_person", name: "Person" }, team = { id: "pw_scope_team", name: "Team" };
await db.query("insert into users (id, name) values ($1, $2), ($3, $4)", [person.id, person.name, team.id, team.name]);

function setup() {
  const opsUsers = new Set([team.id]);
  const auth = {
    async session(request: Request) {
      const who = request.headers.get("cookie") === "who=team" ? team : person;
      return { id: "session", user: who };
    },
    async termsAgreed() { return true; },
  } as unknown as Auth;
  const oauth = new OAuth({ db, auth, publicUrl: ORIGIN, secret: "oauth-scope-test-secret", opsUsers, counts: new OAuthCounts({ db }) });
  const register = (scope?: string) => oauth.register({
    client_name: "ChatGPT", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", ...(scope === undefined ? {} : { scope }),
  });
  const call = async (path: string, init: RequestInit = {}) => (await oauth.handle(new Request(`${ORIGIN}${path}`, init)))!;
  const params = (client: ReturnType<typeof register>, { scope, resource }: { scope?: string; resource?: string } = {}) => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, query: new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri: CALLBACK, state: "scope-state",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      ...(scope === undefined ? {} : { scope }), ...(resource === undefined ? {} : { resource: `${ORIGIN}${resource}` }),
    }) };
  };
  const authorize = (query: URLSearchParams, who = "person") => call(`/oauth/authorize?${query}`, { headers: { cookie: `who=${who}` } });
  const consent = (query: URLSearchParams, who = "person") => call("/oauth/authorize", {
    method: "POST", headers: { origin: ORIGIN, cookie: `who=${who}` }, body: new URLSearchParams({ ...Object.fromEntries(query), decision: "allow" }),
  });
  const token = async (client: ReturnType<typeof register>, fields: Record<string, string>) => {
    const response = await call("/oauth/token", { method: "POST", body: new URLSearchParams({ client_id: client.client_id, ...fields }) });
    return { status: response.status, body: await response.json() };
  };
  const code = async (client: ReturnType<typeof register>, options: { scope?: string; resource?: string } = {}, who = "person") => {
    const { verifier, query } = params(client, options);
    const response = await consent(query, who);
    assert.equal(response.status, 302);
    const granted = new URL(response.headers.get("location")!).searchParams.get("code");
    assert.ok(granted);
    return { verifier, code: granted };
  };
  const exchange = (client: ReturnType<typeof register>, issued: { verifier: string; code: string }, fields: Record<string, string> = {}) => token(client, {
    grant_type: "authorization_code", code: issued.code, code_verifier: issued.verifier, redirect_uri: CALLBACK, ...fields,
  });
  return { oauth, opsUsers, register, params, authorize, consent, token, code, exchange };
}

test("OAuth registration records explicit scopes in the signed client and rejects unknown scopes", () => {
  const { oauth, register } = setup();
  assert.equal(register().scope, "bots", "the existing omitted-scope registration response stays compatible");
  assert.equal(register("ops bots ops").scope, "ops bots");
  assert.throws(() => register("bogus"), /supported scopes/);
  assert.throws(() => oauth.register({ redirect_uris: [CALLBACK], scope: ["bots"] }), /space-separated/);
  const client = register("bots");
  const matched = /^mcp_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(client.client_id)!;
  const metadata = JSON.parse(Buffer.from(matched[1], "base64url").toString());
  assert.deepEqual(metadata.s, ["bots"]);
});

test("OAuth authorization rejects unknown, unregistered and mismatched scopes on GET and POST", async () => {
  const { register, params, authorize, consent } = setup();
  const defaults = register(), bots = register("bots");
  for (const [client, scope, resource] of [
    [defaults, "bogus", undefined], [defaults, "bots bogus", "/mcp"], [bots, "ops", "/ops/mcp"],
    [defaults, "bots", "/ops/mcp"], [defaults, "ops", "/mcp"],
  ] as const) {
    const { query } = params(client, { scope, resource });
    for (const response of [await authorize(query, "team"), await consent(query, "team")]) {
      assert.equal(response.status, 302);
      const redirect = new URL(response.headers.get("location")!);
      assert.equal(redirect.searchParams.get("error"), "invalid_scope");
      assert.equal(redirect.searchParams.get("state"), "scope-state");
    }
  }
});

test("OAuth defaults preserve ChatGPT, Codex and ops clients; consent displays the requested and granted scope", async () => {
  const { register, params, authorize, code, exchange } = setup();
  const client = register();
  assert.equal(JSON.parse(Buffer.from(/^mcp_([^.]+)/.exec(client.client_id)![1], "base64url").toString()).s, undefined, "legacy signed client payload remains supported");
  for (const options of [{}, { scope: "" }, { scope: "bots", resource: "/mcp" }]) {
    const response = await authorize(params(client, options).query);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Requested scope: <code>bots<\/code>\. This connection grants <code>bots<\/code>/);
    const granted = await exchange(client, await code(client, options));
    assert.equal(granted.status, 200);
    assert.equal(granted.body.scope, "bots");
  }
  for (const options of [{ resource: "/ops/mcp" }, { scope: "ops" }, { scope: "bots ops", resource: "/ops/mcp" }]) {
    const response = await authorize(params(client, options).query, "team");
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Requested scope: <code>(?:bots )?ops<\/code>\. This connection grants <code>ops<\/code>/);
    const granted = await exchange(client, await code(client, options, "team"));
    assert.equal(granted.status, 200);
    assert.equal(granted.body.scope, "ops", "one-resource grants never issue the other requested scope");
  }
});

test("OAuth checks every requested ops scope against the subject at both authorization steps", async () => {
  const { register, params, authorize, consent } = setup();
  const client = register();
  for (const options of [{ scope: "ops" }, { resource: "/ops/mcp" }, { scope: "bots ops", resource: "/mcp" }]) {
    const { query } = params(client, options);
    for (const response of [await authorize(query), await consent(query)]) {
      assert.equal(response.status, 403);
      assert.match(await response.text(), /for the camelBots team only/);
    }
  }
});

test("OAuth code exchange rechecks ops membership and prevents unknown or expanded token scopes", async () => {
  const { opsUsers, register, code, exchange } = setup();
  const client = register();
  for (const scope of ["bogus", "bots ops", "ops"]) {
    const issued = await code(client, { scope: "bots" });
    const response = await exchange(client, issued, { scope });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "invalid_scope");
  }
  const issued = await code(client, { scope: "ops" }, "team");
  const before = (await db.query("select count(*)::int as n from mcp_grants where owner = $1", [team.id])).rows[0].n;
  opsUsers.delete(team.id);
  const denied = await exchange(client, issued);
  assert.equal(denied.status, 400);
  assert.equal(denied.body.error, "invalid_scope");
  assert.equal((await db.query("select count(*)::int as n from mcp_grants where owner = $1", [team.id])).rows[0].n, before);
});

test("OAuth refresh checks registration, scopes and current ops membership, including retries during the grace period", async () => {
  const { opsUsers, register, code, exchange, token } = setup();
  const client = register("ops");
  const issued = await exchange(client, await code(client, { scope: "ops" }, "team"));
  assert.equal(issued.status, 200);
  for (const scope of ["bogus", "bots", "bots ops"]) {
    const denied = await token(client, { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, scope });
    assert.equal(denied.status, 400);
    assert.equal(denied.body.error, "invalid_scope");
  }
  const fields = { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, scope: "ops" };
  const refreshed = await token(client, fields);
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.scope, "ops");
  const before = (await db.query("select count(*)::int as n from mcp_tokens")).rows[0].n;
  opsUsers.delete(team.id);
  for (const refresh_token of [issued.body.refresh_token, refreshed.body.refresh_token]) {
    const denied = await token(client, { grant_type: "refresh_token", refresh_token });
    assert.equal(denied.status, 400);
    assert.equal(denied.body.error, "invalid_scope");
  }
  assert.equal((await db.query("select count(*)::int as n from mcp_tokens")).rows[0].n, before);
});

test("OAuth token endpoints enforce a client's registered scopes even for pre-existing codes and grants", async () => {
  const { register, code, exchange, token } = setup();
  const client = register("bots");
  const issued = await code(client, { scope: "bots" }, "team");
  const hash = createHash("sha256").update(issued.code).digest("hex");
  await db.query("update mcp_tokens set data = jsonb_set(data, '{resource}', '\"ops\"') where sha256 = $1", [hash]);
  const deniedCode = await exchange(client, issued);
  assert.equal(deniedCode.body.error, "invalid_scope");

  const granted = await exchange(client, await code(client, { scope: "bots" }, "team"));
  assert.equal(granted.status, 200);
  await db.query("update mcp_grants set resource = 'ops' where client_id = $1", [client.client_id]);
  const deniedRefresh = await token(client, { grant_type: "refresh_token", refresh_token: granted.body.refresh_token });
  assert.equal(deniedRefresh.body.error, "invalid_scope");
});

test("OAuth /oauth/revoke enforces client ownership binding (RFC 7009) and consent awaits opsEvent", async () => {
  const { oauth, register, code, exchange } = setup();
  const clientA = register("bots");
  const clientB = register("bots");

  const grantA = await exchange(clientA, await code(clientA, { scope: "bots" }));
  const grantB = await exchange(clientB, await code(clientB, { scope: "bots" }));
  assert.equal(grantA.status, 200);
  assert.equal(grantB.status, 200);

  // Consent already awaited its mcp_consent ops_events write before returning the redirect.
  const { rows: consentRows } = await db.query("select count(*)::int as n from ops_events where kind = 'mcp_consent' and subject = $1", [person.id]);
  assert.ok(consentRows[0].n >= 2);

  const revoke = (client: ReturnType<typeof register>, tok: string) => oauth.handle(new Request(`${ORIGIN}/oauth/revoke`, {
    method: "POST",
    body: new URLSearchParams({ client_id: client.client_id, token: tok }),
  }));

  // Client B presenting Client A's access or refresh token gets 200 OK (RFC 7009) but MUST NOT revoke Client A's grant.
  assert.equal((await revoke(clientB, grantA.body.access_token))!.status, 200);
  assert.equal((await revoke(clientB, grantA.body.refresh_token))!.status, 200);
  assert.ok(await oauth.authenticate(`Bearer ${grantA.body.access_token}`), "Client A's access token still works after Client B attempted to revoke it");

  // Client A revoking its own token ends Client A's grant and leaves Client B's grant intact.
  assert.equal((await revoke(clientA, grantA.body.access_token))!.status, 200);
  assert.equal(await oauth.authenticate(`Bearer ${grantA.body.access_token}`), undefined, "Client A's token is revoked");
  assert.ok(await oauth.authenticate(`Bearer ${grantB.body.access_token}`), "Client B's grant stands");
});
