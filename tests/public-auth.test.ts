import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as oidc from "openid-client";
import {
  oidcProvider,
  newChallenge,
  identityOwner,
} from "../server/auth-oidc.ts";
import { createApp } from "../server/app.ts";
import { Store } from "../server/store.ts";

// Synthetic issuer, keys and tokens exist only in this test process. No provider
// registration, discovery request, credential file or paid inference is used.
function issuerFixture() {
  const issuer = "https://identity.invalid",
    callback = "https://bots.camelai.com/api/auth/callback";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const config = new oidc.Configuration(
    {
      issuer,
      authorization_endpoint: issuer + "/authorize",
      token_endpoint: issuer + "/token",
      jwks_uri: issuer + "/jwks",
      id_token_signing_alg_values_supported: ["RS256"],
    },
    "public-pilot",
    { id_token_signed_response_alg: "RS256" },
    oidc.None(),
  );
  let claims: Record<string, unknown> = {},
    tamper = false,
    expectedChallenge = "",
    expectedVerifier = "";
  config[oidc.customFetch] = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, issuer);
    if (url.pathname === "/jwks")
      return Response.json({
        keys: [
          {
            ...publicKey.export({ format: "jwk" }),
            kid: "fixture",
            alg: "RS256",
            use: "sig",
          },
        ],
      });
    assert.equal(url.pathname, "/token");
    const body = new URLSearchParams(String(options?.body));
    assert.equal(body.get("redirect_uri"), callback);
    assert.equal(body.get("code_verifier"), expectedVerifier);
    assert.equal(
      createHash("sha256")
        .update(body.get("code_verifier")!)
        .digest("base64url"),
      expectedChallenge,
    );
    const data =
      Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture" })).toString(
        "base64url",
      ) +
      "." +
      Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signature = sign("sha256", Buffer.from(data), privateKey).toString(
      "base64url",
    );
    return Response.json({
      access_token: "synthetic-unused",
      token_type: "Bearer",
      id_token:
        data + "." + (tamper ? "a".repeat(signature.length) : signature),
    });
  };
  const provider = oidcProvider(config, callback);
  const prepare = async (
    subject = "alice",
    overrides = {},
    invalidSignature = false,
  ) => {
    const challenge = newChallenge(),
      authorization = new URL(await provider.begin(challenge));
    expectedVerifier = challenge.verifier;
    expectedChallenge = authorization.searchParams.get("code_challenge")!;
    assert.equal(
      authorization.searchParams.get("code_challenge_method"),
      "S256",
    );
    assert.equal(authorization.searchParams.get("scope"), "openid");
    claims = {
      iss: issuer,
      sub: subject,
      aud: "public-pilot",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
      nonce: challenge.nonce,
      ...overrides,
    };
    tamper = invalidSignature;
    return {
      challenge,
      url: new URL(callback + "?code=synthetic&state=" + challenge.state),
    };
  };
  return { provider, prepare, issuer };
}
test("OIDC SDK verifies signature, issuer, audience, nonce, expiration, state and PKCE with stable scoped subjects", async () => {
  const f = issuerFixture(),
    valid = await f.prepare();
  assert.equal(
    await f.provider.finish(valid.url, valid.challenge),
    identityOwner(f.issuer, "alice"),
  );
  assert.notEqual(
    identityOwner(f.issuer, "alice"),
    identityOwner(f.issuer, "bob"),
  );
  assert.notEqual(
    identityOwner(f.issuer, "alice"),
    identityOwner("https://other.invalid", "alice"),
  );
  for (const overrides of [
    { iss: "https://forged.invalid" },
    { aud: "another-client" },
    { nonce: "forged" },
    { exp: 1 },
    { sub: "" },
  ]) {
    const x = await f.prepare("alice", overrides);
    await assert.rejects(f.provider.finish(x.url, x.challenge));
  }
  const tampered = await f.prepare("alice", {}, true);
  await assert.rejects(f.provider.finish(tampered.url, tampered.challenge));
  const state = await f.prepare();
  state.url.searchParams.set("state", "forged");
  await assert.rejects(f.provider.finish(state.url, state.challenge));
  await assert.rejects(
    f.provider.finish(
      new URL("https://evil.invalid/api/auth/callback"),
      state.challenge,
    ),
  );
});
test("public HTTP login creates separate owners, consumes challenges once, keeps CSRF and ownership, disables shared login and inference", async () => {
  const dir = mkdtempSync(join(tmpdir(), "public-auth-")),
    f = issuerFixture(),
    origin = "https://bots.camelai.com";
  let currentSubject = "alice";
  const instance = await createApp({
    dataPath: join(dir, "control.sqlite"),
    publicAccess: true,
    publicOrigin: origin,
    identityProvider: {
      begin: f.provider.begin,
      async finish(url, challenge) {
        // Prepare the signed provider response for this independently stored HTTP
        // challenge, using a trusted test adapter; production uses the SDK above.
        assert.equal(url.searchParams.get("state"), challenge.state);
        return identityOwner(f.issuer, currentSubject);
      },
    },
  });
  const { app, store } = instance;
  try {
    const legacyCookie = "b".repeat(64);
    store.db
      .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
      .run(legacyCookie, "local-owner", "synthetic-csrf", Date.now() + 60000);
    assert.equal(
      (
        await app.inject({
          url: "/api/session",
          headers: { cookie: "session=" + legacyCookie },
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/login",
          headers: { origin },
          payload: {},
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ url: "/api/auth/config" })).json().builder,
      "fixture",
    );
    const login = async () => {
      const start = await app.inject({
        method: "POST",
        url: "/api/auth/start",
        headers: { origin },
        payload: {},
      });
      assert.equal(start.statusCode, 200);
      assert.match(
        start.headers["set-cookie"]!.toString(),
        /HttpOnly; Secure; SameSite=Lax/,
      );
      const cookie = start.headers["set-cookie"]!.toString().split(";")[0],
        state = new URL(start.json().url).searchParams.get("state");
      const callback = "/api/auth/callback?code=synthetic&state=" + state;
      const result = await app.inject({ url: callback, headers: { cookie } });
      assert.equal(result.statusCode, 302);
      assert.equal(result.headers.location, "/");
      assert.equal(
        (await app.inject({ url: callback, headers: { cookie } })).statusCode,
        401,
      );
      const sessionCookie = (result.headers["set-cookie"] as string[])[0].split(
        ";",
      )[0];
      const session = (
        await app.inject({
          url: "/api/session",
          headers: { cookie: sessionCookie },
        })
      ).json();
      return {
        session,
        headers: {
          cookie: sessionCookie,
          origin,
          "x-csrf-token": session.csrf,
        },
      };
    };
    const alice = await login();
    const bot = (
      await app.inject({
        method: "POST",
        url: "/api/bots",
        headers: alice.headers,
        payload: { name: "Alice bot" },
      })
    ).json();
    assert.equal(bot.owner, alice.session.owner);
    currentSubject = "bob";
    const bob = await login();
    assert.notEqual(alice.session.owner, bob.session.owner);
    assert.equal(
      (await app.inject({ url: "/api/bots/" + bot.id, headers: bob.headers }))
        .statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/${bot.id}/stop`,
          headers: { ...bob.headers, "idempotency-key": randomUUID() },
          payload: {},
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/bots",
          headers: { cookie: bob.headers.cookie, origin },
          payload: { name: "forged" },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/start",
          headers: { origin: "https://evil.invalid" },
          payload: {},
        })
      ).statusCode,
      403,
    );
    const actionHeaders = { ...alice.headers, "idempotency-key": randomUUID() };
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/${bot.id}/files`,
          headers: actionHeaders,
          payload: { files: bot.files },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/${bot.id}/files`,
          headers: actionHeaders,
          payload: { files: bot.files },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        store.db
          .prepare("SELECT n FROM public_usage WHERE owner=?")
          .get(bot.owner) as { n: number }
      ).n,
      1,
    );
    for (let i = 0; i < 19; i++) store.reservePublicOperation(bot.owner);
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/${bot.id}/files`,
          headers: { ...actionHeaders, "idempotency-key": randomUUID() },
          payload: { files: bot.files },
        })
      ).statusCode,
      429,
    );
    assert.equal((await app.inject({ url: "/api/bots" })).statusCode, 401);
    const bad = await app.inject({
      url: "/api/auth/callback?code=never-disclose-provider-code&state=forged",
    });
    assert.equal(bad.statusCode, 401);
    assert.doesNotMatch(bad.body, /never-disclose/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("public admission limits persist across restart and cap accounts and total operations atomically", () => {
  const dir = mkdtempSync(join(tmpdir(), "public-limit-")),
    file = join(dir, "control.sqlite");
  let store = new Store(file);
  try {
    for (let i = 0; i < 100; i++)
      store.admitAccount(identityOwner("https://identity.invalid", String(i)));
    store.close();
    store = new Store(file);
    store.admitAccount(identityOwner("https://identity.invalid", "0"));
    assert.throws(
      () =>
        store.admitAccount(identityOwner("https://identity.invalid", "101")),
      /capacity/,
    );
    for (let i = 0; i < 5; i++)
      for (let j = 0; j < 20; j++) store.reservePublicOperation("user" + i);
    assert.throws(
      () => store.reservePublicOperation("different-user"),
      /allowance/,
    );
    store.reservePublicOperation("user0", Date.now() + 86400000);
    assert.equal(
      (
        store.db.prepare("SELECT sum(n) n FROM public_usage").get() as {
          n: number;
        }
      ).n,
      1,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
