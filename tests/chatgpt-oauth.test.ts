import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import * as oidc from "openid-client";
import {
  createChatGptOAuthProvider,
  newLinkChallenge,
  validateTokenClaims,
  trustedHttps,
} from "../server/chatgpt-oauth.ts";

const origin = "https://bots.example.test",
  issuer = "https://identity.example.test",
  resource = origin + "/chatgpt/mcp";
function providerFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const metadata = {
    issuer,
    authorization_endpoint: issuer + "/authorize",
    token_endpoint: issuer + "/token",
    jwks_uri: issuer + "/jwks",
    userinfo_endpoint: issuer + "/userinfo",
    introspection_endpoint: issuer + "/introspect",
    authorization_response_iss_parameter_supported: true,
    code_challenge_methods_supported: ["S256"],
    response_types_supported: ["code"],
    scopes_supported: ["openid", "email", "read", "write", "deploy"],
    id_token_signing_alg_values_supported: ["RS256"],
  };
  const config = new oidc.Configuration(
    metadata,
    "link-client",
    { id_token_signed_response_alg: "RS256" },
    oidc.None(),
  );
  let claims: Record<string, unknown> = {},
    user: Record<string, unknown> = {},
    verifier = "",
    challenge = "",
    tamper = false,
    exchanges = 0;
  config[oidc.customFetch] = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, issuer);
    if (url.pathname === "/jwks")
      return Response.json({
        keys: [
          {
            ...publicKey.export({ format: "jwk" }),
            kid: "test",
            alg: "RS256",
            use: "sig",
          },
        ],
      });
    if (url.pathname === "/userinfo") return Response.json(user);
    if (url.pathname === "/introspect") return Response.json({ active: false });
    assert.equal(url.pathname, "/token");
    exchanges++;
    const body = new URLSearchParams(String(options?.body));
    assert.equal(
      body.get("redirect_uri"),
      origin + "/api/chatgpt/link/callback",
    );
    assert.equal(body.get("code_verifier"), verifier);
    assert.equal(
      createHash("sha256").update(verifier).digest("base64url"),
      challenge,
    );
    const data =
      Buffer.from(JSON.stringify({ alg: "RS256", kid: "test" })).toString(
        "base64url",
      ) +
      "." +
      Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signature = sign("sha256", Buffer.from(data), privateKey).toString(
      "base64url",
    );
    return Response.json({
      access_token: "synthetic-link-access",
      token_type: "Bearer",
      id_token:
        data + "." + (tamper ? "a".repeat(signature.length) : signature),
    });
  };
  const provider = createChatGptOAuthProvider(config, { origin });
  const prepare = async (
    overrides = {},
    userOverrides = {},
    invalidSignature = false,
  ) => {
    const c = newLinkChallenge(),
      authorization = new URL(await provider.begin(c));
    verifier = c.verifier;
    challenge = authorization.searchParams.get("code_challenge")!;
    assert.equal(authorization.searchParams.get("scope"), "openid email");
    assert.equal(
      authorization.searchParams.get("code_challenge_method"),
      "S256",
    );
    assert.equal(authorization.searchParams.get("response_type"), "code");
    assert.equal(authorization.searchParams.get("prompt"), "select_account");
    const now = Math.floor(Date.now() / 1000);
    claims = {
      iss: issuer,
      sub: "provider-alice",
      aud: "link-client",
      iat: now,
      exp: now + 300,
      nonce: c.nonce,
      ...overrides,
    };
    user = {
      sub: "provider-alice",
      email: "alice@example.test",
      email_verified: true,
      ...userOverrides,
    };
    tamper = invalidSignature;
    return {
      challenge: c,
      url: new URL(
        origin +
          "/api/chatgpt/link/callback?code=synthetic&state=" +
          c.state +
          "&iss=" +
          encodeURIComponent(issuer),
      ),
    };
  };
  return { provider, prepare, config, metadata, exchanges: () => exchanges };
}
test("real OIDC SDK account linking verifies signature, issuer, audience, nonce, state, PKCE and verified UserInfo", async () => {
  const f = providerFixture(),
    valid = await f.prepare();
  assert.deepEqual(await f.provider.finish(valid.url, valid.challenge), {
    issuer,
    subject: "provider-alice",
  });
  for (const claims of [
    { iss: "https://forged.test" },
    { aud: "foreign" },
    { nonce: "wrong" },
    { exp: 1 },
    { sub: "" },
  ]) {
    const x = await f.prepare(claims);
    await assert.rejects(f.provider.finish(x.url, x.challenge));
  }
  for (const user of [
    { sub: "foreign" },
    { email_verified: false },
    { email: undefined },
  ]) {
    const x = await f.prepare({}, user);
    await assert.rejects(f.provider.finish(x.url, x.challenge));
  }
  const forged = await f.prepare({}, {}, true);
  await assert.rejects(f.provider.finish(forged.url, forged.challenge));
  for (const query of ["state", "iss"]) {
    const x = await f.prepare();
    x.url.searchParams.set(query, "wrong");
    const before = f.exchanges();
    await assert.rejects(f.provider.finish(x.url, x.challenge));
    assert.equal(f.exchanges(), before);
  }
  const absent = await f.prepare();
  absent.url.searchParams.delete("iss");
  await assert.rejects(f.provider.finish(absent.url, absent.challenge));
  const duplicate = await f.prepare();
  duplicate.url.searchParams.append("iss", issuer);
  await assert.rejects(f.provider.finish(duplicate.url, duplicate.challenge));
  assert.deepEqual(await f.provider.introspect("synthetic"), { active: false });
});
test("provider configuration fails closed on missing PKCE, scopes, issuer identification, UserInfo and insecure endpoints", () => {
  const f = providerFixture();
  for (const override of [
    { code_challenge_methods_supported: ["plain"] },
    { scopes_supported: ["openid"] },
    { authorization_response_iss_parameter_supported: false },
    { userinfo_endpoint: undefined },
    { introspection_endpoint: "http://identity.test/introspect" },
  ]) {
    const config = new oidc.Configuration(
      { ...f.metadata, ...override },
      "link-client",
      {},
      oidc.None(),
    );
    assert.throws(() => createChatGptOAuthProvider(config, { origin }));
  }
  for (const url of [
    "http://localhost",
    "https://user:pass@example.test",
    "https://example.test?x=1",
    "https://example.test#fragment",
  ])
    assert.throws(() => trustedHttps(url));
});
test("MCP introspection rejects wrong resource/client/issuer, inactive, expired, future, overlong and widened scopes", () => {
  const now = 1800000000000,
    issued = now / 1000;
  const claims = {
    active: true,
    token_type: "Bearer",
    iss: issuer,
    sub: "alice",
    client_id: "chatgpt-client",
    aud: resource,
    iat: issued - 20,
    auth_time: issued - 30,
    exp: issued + 300,
    scope: "openid email read write",
  };
  const options = { issuer, resource, clientIds: ["chatgpt-client"], now };
  assert.deepEqual(validateTokenClaims(claims, options).scopes, [
    "read",
    "write",
  ]);
  assert.deepEqual(
    validateTokenClaims({ ...claims, aud: [resource] }, options).scopes,
    ["read", "write"],
  );
  for (const override of [
    { active: false },
    { iss: issuer + "/" },
    { client_id: "link-client" },
    { aud: "https://other.test" },
    { aud: [resource, "https://other.test"] },
    { sub: "" },
    { exp: issued },
    { iat: issued + 1 },
    { iat: undefined },
    { exp: "1800000500" },
    { nbf: issued + 1 },
    { nbf: "bad" },
    { auth_time: undefined },
    { auth_time: issued + 1 },
    { exp: issued + 7200 },
    { scope: "read build" },
    { scope: "read admin" },
    { scope: "read read" },
    { scope: "read  write" },
    { scope: undefined },
    { token_type: "refresh_token" },
  ])
    assert.throws(() =>
      validateTokenClaims({ ...claims, ...override }, options),
    );
});
