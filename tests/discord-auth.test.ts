import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { discordProvider, discordOwner } from "../server/auth-discord.ts";
import { newChallenge } from "../server/auth-oidc.ts";
import { createApp } from "../server/app.ts";
import {
  SigninProviderFailure,
  type SigninDiagnostic,
} from "../server/auth-diagnostics.ts";
const origin = "https://bots.camelai.com",
  clientId = "1556800379226951682",
  secret = "synthetic-application-oauth-secret",
  token = "synthetic-user-access-token",
  alice = "1550000000000000001",
  bob = "1550000000000000002";
function transport() {
  let user: Record<string, unknown> = {
    id: alice,
    username: "Synthetic Alice",
    email: "never-retain@example.invalid",
  };
  let grant: Record<string, unknown> = {
    access_token: token,
    refresh_token: "synthetic-refresh-token",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "identify",
  };
  const calls: { url: string; options: RequestInit | undefined }[] = [];
  let fault: "token" | "profile" | "large" | "network" | undefined;
  const request: typeof fetch = async (input, options) => {
    const url = String(input);
    calls.push({ url, options });
    assert.equal(options?.redirect, "error");
    assert(options?.signal);
    if (fault === "network")
      throw Error("Never disclose " + secret + " " + token);
    if (url === "https://discord.com/api/oauth2/token") {
      assert.equal(options?.method, "POST");
      assert.equal(
        (options?.headers as Record<string, string>).Authorization,
        "Basic " + Buffer.from(clientId + ":" + secret).toString("base64"),
      );
      const body = new URLSearchParams(String(options?.body));
      assert.equal(body.get("redirect_uri"), origin + "/api/auth/callback");
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.size, 3);
      if (fault === "token")
        return Response.json({ error: secret + token }, { status: 400 });
      if (fault === "large") return Response.json({ data: "x".repeat(20000) });
      return Response.json(grant);
    }
    assert.equal(url, "https://discord.com/api/v10/users/@me");
    assert.equal(options?.method, "GET");
    assert.equal(
      (options?.headers as Record<string, string>).Authorization,
      "Bearer " + token,
    );
    if (fault === "profile")
      return Response.json({ error: secret + token }, { status: 401 });
    return Response.json(user);
  };
  const provider = discordProvider(
    { origin, clientId, clientSecret: secret },
    request,
  );
  return {
    provider,
    calls,
    setUser: (u: Record<string, unknown>) => {
      user = u;
    },
    setGrant: (g: Record<string, unknown>) => {
      grant = g;
    },
    setFault: (f: typeof fault) => {
      fault = f;
    },
  };
}
test("signin diagnostics distinguish safe failure stages and persisted challenges survive web restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "discord-diagnostic-"));
  const f = transport(),
    events: SigninDiagnostic[] = [];
  const options = {
    dataPath: join(dir, "control.sqlite"),
    publicAccess: true,
    publicOrigin: origin,
    identityProvider: f.provider,
    signinDiagnostic: (event: SigninDiagnostic) => {
      events.push(event);
    },
  };
  let instance = await createApp(options);
  const start = async () => {
    const r = await instance.app.inject({
      method: "POST",
      url: "/api/auth/start",
      headers: { origin },
      payload: {},
    });
    return {
      cookie: String(r.headers["set-cookie"]).split(";")[0],
      url:
        "/api/auth/callback?code=synthetic-code&state=" +
        new URL(r.json().url).searchParams.get("state"),
    };
  };
  const finish = (flow: { cookie: string; url: string }) =>
    instance.app.inject({ url: flow.url, headers: { cookie: flow.cookie } });
  try {
    const saved = await start();
    await instance.app.close();
    instance = await createApp(options);
    assert.equal((await finish(saved)).statusCode, 302);
    assert.equal((await finish(saved)).statusCode, 401);
    assert.equal(events.at(-1)?.category, "challenge-missing");
    assert.equal(
      (await instance.app.inject({ url: saved.url })).statusCode,
      401,
    );
    assert.equal(events.at(-1)?.category, "challenge-cookie-missing");
    const expired = await start();
    instance.store.db.prepare("UPDATE auth_challenges SET expires=0").run();
    assert.equal((await finish(expired)).statusCode, 401);
    assert.equal(events.at(-1)?.category, "challenge-expired");
    for (const [fault, category] of [
      ["token", "token-response"],
      ["profile", "user-response"],
      ["network", "token-request"],
    ] as const) {
      f.setFault(fault);
      const result = await finish(await start());
      assert.equal(result.statusCode, 401);
      assert.deepEqual(result.json(), {
        error: "Sign-in failed or expired. Start again.",
      });
      assert.equal(events.at(-1)?.category, category);
    }
    f.setFault(undefined);
    f.setGrant({
      access_token: token,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "email",
    });
    await finish(await start());
    assert.equal(
      events.at(-1)?.category,
      "token-schema:scope:present:string:invalid",
    );
    const serialized = JSON.stringify(events);
    for (const value of [
      secret,
      token,
      "synthetic-code",
      "never-retain",
      saved.cookie,
      new URL("https://bots.camelai.com" + saved.url).searchParams.get(
        "state",
      )!,
    ])
      assert(!serialized.includes(value));
    const challenge = newChallenge();
    await assert.rejects(
      f.provider.finish(
        new URL(origin + "/api/auth/callback?code=synthetic-code&state=forged"),
        challenge,
      ),
      (error: unknown) =>
        error instanceof SigninProviderFailure &&
        error.category === "callback-binding" &&
        !error.cause,
    );
  } finally {
    await instance.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("token schema diagnostics expose only fixed field/presence/type/issue categories while retaining exact validation", async () => {
  const valid = {
    access_token: token,
    token_type: "Bearer",
    expires_in: 3600,
    scope: "identify",
  };
  const challenge = newChallenge();
  const callback = new URL(
    origin + "/api/auth/callback?code=synthetic-code&state=" + challenge.state,
  );
  const cases = [
    [{ ...valid, scope: "guilds" }, "scope:present:string:invalid"],
    [{ ...valid, scope: null }, "scope:present:null:invalid_type"],
    [{ ...valid, scope: 1 }, "scope:present:number:invalid_type"],
    [
      { ...valid, token_type: "bearer" },
      "token_type:present:string:invalid_value",
    ],
    [
      { ...valid, token_type: "never-retain" },
      "token_type:present:string:invalid_value",
    ],
    [
      { ...valid, expires_in: "3600" },
      "expires_in:present:string:invalid_type",
    ],
    [{ ...valid, expires_in: 0 }, "expires_in:present:number:too_small"],
    [{ ...valid, access_token: "" }, "access_token:present:string:too_small"],
    [
      { ...valid, access_token: "never-retain\n" },
      "access_token:present:string:invalid_format",
    ],
    [
      { ...valid, access_token: {} },
      "access_token:present:object:invalid_type",
    ],
  ] as const;
  for (const [grant, detail] of cases) {
    const f = transport();
    f.setGrant(grant);
    await assert.rejects(
      f.provider.finish(callback, challenge),
      (error: unknown) => {
        assert(error instanceof SigninProviderFailure);
        assert.equal(error.category, "token-schema:" + detail);
        assert(!JSON.stringify(error).includes("never-retain"));
        assert(!JSON.stringify(error).includes(token));
        assert(!error.cause);
        return true;
      },
    );
    assert.equal(
      f.calls.length,
      1,
      "invalid grant must never reach Current User",
    );
  }
  for (const field of [
    "access_token",
    "token_type",
    "expires_in",
    "scope",
  ] as const) {
    const f = transport();
    const grant: Record<string, unknown> = { ...valid };
    delete grant[field];
    f.setGrant(grant);
    await assert.rejects(
      f.provider.finish(callback, challenge),
      (error: unknown) => {
        assert(error instanceof SigninProviderFailure);
        assert.equal(
          error.category,
          `token-schema:${field}:missing:undefined:${field === "token_type" ? "invalid_value" : "invalid_type"}`,
        );
        return true;
      },
    );
  }
  const f = transport();
  f.setGrant(valid); // Optional refresh_token omitted; it is not required or retained.
  assert.equal(
    await f.provider.finish(callback, challenge),
    discordOwner(alice),
  );
});
test("login accepts identify in a bounded provider scope list while requesting only identify and retaining all credential checks", async () => {
  const valid = {
    access_token: token,
    token_type: "Bearer",
    expires_in: 3600,
    scope: "identify",
  };
  const challenge = newChallenge();
  const callback = new URL(
    origin + "/api/auth/callback?code=synthetic-code&state=" + challenge.state,
  );
  for (const scope of [
    "identify",
    "identify guilds",
    "guilds identify",
    "identify guilds bot applications.commands",
    " identify  ",
    "identify  guilds",
  ]) {
    const f = transport();
    f.setGrant({ ...valid, scope });
    const start = new URL(await f.provider.begin(challenge));
    assert.equal(start.searchParams.get("scope"), "identify");
    assert.equal(
      await f.provider.finish(callback, challenge),
      discordOwner(alice),
    );
    assert.deepEqual(
      f.calls.map((call) => call.url),
      [
        "https://discord.com/api/oauth2/token",
        "https://discord.com/api/v10/users/@me",
      ],
    );
  }
  for (const scope of [
    "",
    " ",
    "guilds",
    "email guilds",
    "identifyemail",
    "IDENTIFY",
    "identify\n",
    "identify\t guilds",
    'identify "guilds"',
    "identify\\guilds",
    "identify " + "x".repeat(200),
  ]) {
    const f = transport();
    f.setGrant({ ...valid, scope });
    await assert.rejects(
      f.provider.finish(callback, challenge),
      /could not be verified/,
    );
    assert.equal(f.calls.length, 1);
  }
  for (const change of [
    { access_token: "" },
    { access_token: "unsafe\n" },
    { access_token: "x".repeat(4097) },
    { token_type: "Basic" },
    { expires_in: 0 },
    { expires_in: "3600" },
  ]) {
    const f = transport();
    f.setGrant({ ...valid, ...change, scope: "identify guilds" });
    await assert.rejects(
      f.provider.finish(callback, challenge),
      /could not be verified/,
    );
    assert.equal(f.calls.length, 1);
  }
});
test("Discord uses confidential code grant and identify-only Current User, stable verified ID ownership and no OIDC/email/guild/bot scope", async () => {
  const f = transport(),
    challenge = newChallenge(),
    start = new URL(await f.provider.begin(challenge));
  assert.equal(f.provider.kind, "discord");
  assert.equal(start.origin, "https://discord.com");
  assert.equal(start.pathname, "/oauth2/authorize");
  assert.equal(start.searchParams.get("scope"), "identify");
  assert.equal(
    start.searchParams.get("redirect_uri"),
    origin + "/api/auth/callback",
  );
  assert.equal(start.searchParams.get("state"), challenge.state);
  assert(!start.searchParams.has("nonce"));
  assert(!start.searchParams.has("code_challenge"));
  assert(!start.searchParams.has("permissions"));
  const callback = new URL(
    origin + "/api/auth/callback?code=synthetic-code&state=" + challenge.state,
  );
  assert.equal(
    await f.provider.finish(callback, challenge),
    discordOwner(alice),
  );
  assert.equal(f.calls.length, 2);
  f.setUser({
    id: alice,
    username: "Renamed",
    email: "another@example.invalid",
  });
  assert.equal(
    await f.provider.finish(callback, challenge),
    discordOwner(alice),
  );
  f.setUser({ id: bob, username: "Synthetic Alice" });
  assert.equal(await f.provider.finish(callback, challenge), discordOwner(bob));
  assert.notEqual(discordOwner(alice), discordOwner(bob));
});
test("Discord rejects forged/duplicate state, redirects, denial, wrong profiles/scopes, provider errors and oversized responses without leaking secrets", async () => {
  const f = transport(),
    challenge = newChallenge(),
    base =
      origin +
      "/api/auth/callback?code=synthetic-code&state=" +
      challenge.state;
  for (const url of [
    base.replace(challenge.state, "forged"),
    base + "&state=" + challenge.state,
    base + "&code=another",
    base + "&error=access_denied",
    base.replace(origin, "https://evil.invalid"),
    base.replace("/api/auth/callback", "/other"),
  ]) {
    await assert.rejects(
      f.provider.finish(new URL(url), challenge),
      /could not be verified/,
    );
  }
  assert.equal(f.calls.length, 0);
  for (const user of [{ id: "forged" }, { id: alice, bot: true }, {}]) {
    f.setUser(user);
    await assert.rejects(
      f.provider.finish(new URL(base), challenge),
      /could not be verified/,
    );
  }
  f.setUser({ id: alice });
  for (const fault of ["token", "profile", "large", "network"] as const) {
    f.setFault(fault);
    await assert.rejects(
      f.provider.finish(new URL(base), challenge),
      (error: Error) => {
        assert.doesNotMatch(error.message, /synthetic|never-retain/);
        return true;
      },
    );
  }
  f.setFault(undefined);
  f.setGrant({
    access_token: token,
    token_type: "Bearer",
    expires_in: 3600,
    scope: "email guilds",
  });
  await assert.rejects(
    f.provider.finish(new URL(base), challenge),
    /could not be verified/,
  );
  assert.throws(
    () =>
      discordProvider({
        origin: "http://bots.camelai.com",
        clientId,
        clientSecret: secret,
      }),
    /trusted/,
  );
  assert.throws(
    () => discordProvider({ origin, clientId, clientSecret: "" }),
    /trusted/,
  );
});
test("Discord HTTP callback accepts returning users with expanded grants, rotates host-only sessions, consumes challenges once and preserves account isolation and CSRF", async () => {
  const dir = mkdtempSync(join(tmpdir(), "discord-signin-")),
    f = transport();
  const { app, store } = await createApp({
    dataPath: join(dir, "control.sqlite"),
    publicAccess: true,
    publicOrigin: origin,
    identityProvider: f.provider,
  });
  try {
    assert.equal(
      (await app.inject({ url: "/api/auth/config" })).json().mode,
      "discord",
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
    const login = async (oldCookie?: string) => {
      const start = await app.inject({
        method: "POST",
        url: "/api/auth/start",
        headers: { origin },
        payload: {},
      });
      assert.equal(start.statusCode, 200);
      assert.equal(
        new URL(start.json().url).searchParams.get("scope"),
        "identify",
      );
      const cookie = start.headers["set-cookie"]!.toString().split(";")[0];
      assert.match(cookie, /^__Host-login_challenge=/);
      const state = new URL(start.json().url).searchParams.get("state"),
        callback = "/api/auth/callback?code=synthetic-code&state=" + state;
      const result = await app.inject({
        url: callback,
        headers: { cookie: cookie + (oldCookie ? "; " + oldCookie : "") },
      });
      assert.equal(result.statusCode, 302);
      assert.equal(result.headers.location, "/");
      const session = (result.headers["set-cookie"] as string[])[0];
      assert.match(
        session,
        /^__Host-session=.*HttpOnly; SameSite=Strict; Path=\/.*Secure/,
      );
      assert.equal(
        (await app.inject({ url: callback, headers: { cookie } })).statusCode,
        401,
      );
      const sessionCookie = session.split(";")[0],
        info = (
          await app.inject({
            url: "/api/session",
            headers: { cookie: sessionCookie },
          })
        ).json();
      assert.equal(info.authMode, "discord");
      return { cookie: sessionCookie, info };
    };
    const first = await login();
    // Model a returning user after a guild/install grant for the same application.
    // This synthetic provider response does not establish Discord's live grant behavior.
    f.setGrant({
      access_token: token,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "identify guilds bot applications.commands",
    });
    const again = await login(first.cookie);
    assert.notEqual(first.cookie, again.cookie);
    assert.equal(first.info.owner, again.info.owner);
    assert.equal(
      (
        await app.inject({
          url: "/api/session",
          headers: { cookie: first.cookie },
        })
      ).statusCode,
      401,
    );
    const headers = {
      cookie: again.cookie,
      origin,
      "x-csrf-token": again.info.csrf,
    };
    const created = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers,
      payload: { name: "Alice bot" },
    });
    assert.equal(created.statusCode, 200);
    const bot = created.json();
    assert.equal(bot.owner, discordOwner(alice));
    f.setUser({ id: bob });
    const second = await login();
    assert.equal(
      (
        await app.inject({
          url: "/api/bots/" + bot.id,
          headers: { cookie: second.cookie },
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/api/bots/${bot.id}/stop`,
          headers: {
            cookie: second.cookie,
            origin,
            "x-csrf-token": second.info.csrf,
            "idempotency-key": randomUUID(),
          },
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
          headers: { cookie: second.cookie, origin },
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
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/start",
          headers: { origin },
          payload: { owner: discordOwner(alice) },
        })
      ).statusCode,
      400,
    );
    const badStart = await app.inject({
        method: "POST",
        url: "/api/auth/start",
        headers: { origin },
        payload: {},
      }),
      badCookie = badStart.headers["set-cookie"]!.toString().split(";")[0];
    store.db.prepare("UPDATE auth_challenges SET expires=0").run();
    assert.equal(
      (
        await app.inject({
          url:
            "/api/auth/callback?code=synthetic-code&state=" +
            new URL(badStart.json().url).searchParams.get("state"),
          headers: { cookie: badCookie },
        })
      ).statusCode,
      401,
    );
    const dump = JSON.stringify([
      store.db.prepare("SELECT * FROM accounts").all(),
      store.db.prepare("SELECT * FROM sessions").all(),
      store.db.prepare("SELECT * FROM bots").all(),
    ]);
    assert.doesNotMatch(
      dump,
      /synthetic-user-access-token|synthetic-refresh-token|never-retain@example/,
    );
    const loggedOut = await app.inject({
      method: "POST",
      url: "/api/logout",
      headers: {
        cookie: second.cookie,
        origin,
        "x-csrf-token": second.info.csrf,
      },
      payload: {},
    });
    assert.equal(loggedOut.statusCode, 200);
    assert.match(
      loggedOut.headers["set-cookie"]!.toString(),
      /__Host-session=;.*Secure/,
    );
    assert.equal(
      (
        await app.inject({
          url: "/api/session",
          headers: { cookie: second.cookie },
        })
      ).statusCode,
      401,
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
