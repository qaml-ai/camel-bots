import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import {
  ByobProfileInput,
  PROFILE_AVATAR_BYTES,
  PROFILE_BODY_LIMIT,
} from "../server/byob-profile.ts";
import { createDiscordProfileUpdater } from "../runner/discord-profile.ts";
import { discordOwner } from "../server/auth-discord.ts";
import { ByobIdentityStore } from "../server/byob-store.ts";
import { ByobIdentityService } from "../server/byob-service.ts";
import {
  ByobCredentialVault,
  EncryptedSqliteSecretBackend,
} from "../server/byob-vault.ts";
import { registerByobRoutes } from "../server/byob-routes.ts";
import {
  discordPlatformRequestLimit,
  assertPublicDiscordResult,
} from "../server/discord-platform-rpc.ts";
import {
  trustedPlatformFixture,
  gate,
} from "./helpers/trusted-discord-runtime.ts";
import type { BotIdentity } from "../server/bot-identity.ts";
import type { ByobProvider } from "../server/byob-provider.ts";

const human = "1550000000000000001",
  owner = discordOwner(human),
  applicationId = "1550000000000000002",
  botUserId = "1550000000000000003",
  token = "synthetic-private-profile-token";
const brand = {
  displayName: "Original",
  applicationName: "Fixture app",
  avatarUrl: null,
};
const edit = {
  credentialGeneration: 1,
  confirm: true as const,
  username: "Changed",
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jlpQAAAAASUVORK5CYII=",
  "base64",
);
const image = (bytes = png, mime = "png") =>
  `data:image/${mime};base64,${bytes.toString("base64")}`;
const lease = (): BotIdentity => ({
  identityId: randomUUID(),
  kind: "byob",
  ownerId: owner,
  applicationId,
  botUserId,
  credentialGeneration: 1,
  status: "ready",
});
function providerFixture(
  options: {
    patch?: () => Promise<Response>;
    application?: () => Promise<Response>;
    user?: () => Promise<Response>;
  } = {},
) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const request: typeof fetch = async (url, init) => {
    const path = String(url);
    calls.push({ url: path, method: init?.method ?? "GET", body: init?.body });
    assert.equal(init?.redirect, "error");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bot " + token,
    );
    if (init?.method === "PATCH")
      return (
        options.patch?.() ??
        Response.json({
          id: botUserId,
          bot: true,
          username: "Changed",
          avatar: "a".repeat(32),
          token,
          secretRef: "diagnostic-secret",
        })
      );
    if (path.endsWith("/applications/@me"))
      return (
        options.application?.() ??
        Response.json({
          id: applicationId,
          name: brand.applicationName,
          bot: { id: botUserId },
          owner: { id: human },
          bot_require_code_grant: false,
        })
      );
    assert(path.endsWith("/users/@me"));
    return (
      options.user?.() ??
      Response.json({
        id: botUserId,
        bot: true,
        username: brand.displayName,
        avatar: null,
      })
    );
  };
  return { calls, request };
}
function serviceFixture(profile?: ByobProvider["profile"]) {
  const db = new DatabaseSync(":memory:"),
    store = new ByobIdentityStore(db),
    backend = new EncryptedSqliteSecretBackend(db, randomBytes(32)),
    vault = new ByobCredentialVault(db, backend),
    context = { ownerId: owner, projectId: randomUUID() };
  let active = true;
  const service = new ByobIdentityService(
    store,
    vault,
    {
      verify: async () => ({
        applicationId,
        botUserId,
        brand,
        installable: true,
      }),
      installation: async () => ({ status: "ready" }),
      profile,
    },
    { fence() {}, async stop() {}, async start() {}, ready: () => true },
    {
      assertProject: (actor, project) => {
        if (!active || actor !== owner || project !== context.projectId)
          throw Error("Project denied");
      },
      authorizeInstallation: async () => {},
      applicationAvailable: (id) => id === applicationId,
    },
  );
  return {
    db,
    store,
    service,
    context,
    deactivate: () => {
      active = false;
    },
    connect: () =>
      service.connect(context, { applicationId, token, consent: true }),
    close: () => {
      backend.close();
      db.close();
    },
  };
}

test("profile validation rejects URLs, MIME deception, malformed base64, image dimensions, excessive bytes, names and extra authority hints", () => {
  assert(ByobProfileInput.safeParse({ ...edit, avatar: image() }).success);
  assert(ByobProfileInput.safeParse({ ...edit, avatar: null }).success);
  for (const avatar of [
    "https://127.0.0.1/private",
    "file:///etc/passwd",
    "data:image/svg+xml;base64,PHN2Zy8+",
    image(png, "jpeg"),
    image(Buffer.from("not an image")),
    image(Buffer.alloc(PROFILE_AVATAR_BYTES + 1)),
    image().slice(0, -1),
  ])
    assert(!ByobProfileInput.safeParse({ ...edit, avatar }).success);
  const bomb = Buffer.from(png);
  bomb.writeUInt32BE(100000, 16);
  assert(!ByobProfileInput.safeParse({ ...edit, avatar: image(bomb) }).success);
  for (const username of [
    "x",
    "x".repeat(33),
    "everyone",
    "Discord Bot",
    "@fake",
    "name#x",
    "name:x",
    " hi",
    "name\n",
  ])
    assert(!ByobProfileInput.safeParse({ ...edit, username }).success);
  assert(!ByobProfileInput.safeParse({ ...edit, ownerId: owner }).success);
  assert(!ByobProfileInput.safeParse({ ...edit, confirm: false }).success);
  assert(
    !ByobProfileInput.safeParse({ credentialGeneration: 1, confirm: true })
      .success,
  );
});

test("trusted profile transport refreshes owner/application/bot proof, sends one fixed PATCH and returns only sanitized brand", async () => {
  const f = providerFixture();
  const result = await createDiscordProfileUpdater(f.request)(
    token,
    lease(),
    { ...edit, avatar: null },
    () => true,
  );
  assert.equal(result.status, "updated");
  assert.deepEqual(
    f.calls.map((call) => [call.method, call.url]),
    [
      ["GET", "https://discord.com/api/v10/applications/@me"],
      ["GET", "https://discord.com/api/v10/users/@me"],
      ["PATCH", "https://discord.com/api/v10/users/@me"],
    ],
  );
  assert.deepEqual(JSON.parse(String(f.calls[2].body)), {
    username: "Changed",
    avatar: null,
  });
  assertPublicDiscordResult(result);
  assert(!JSON.stringify(result).includes(token));
  assert(!JSON.stringify(result).includes("diagnostic-secret"));
});

test("managed identity, stale lease, transferred ownership and mismatched bot never reach PATCH", async () => {
  for (const identity of [
    { ...lease(), kind: "managed" as const, ownerId: null },
    { ...lease(), credentialGeneration: 2 },
  ]) {
    const f = providerFixture();
    assert.equal(
      (
        await createDiscordProfileUpdater(f.request)(
          token,
          identity,
          edit,
          () => true,
        )
      ).status,
      "changed",
    );
    assert.equal(f.calls.length, 0);
  }
  for (const fixture of [
    providerFixture({
      application: async () =>
        Response.json({
          id: applicationId,
          name: "Fixture",
          bot: { id: botUserId },
          owner: { id: "1550000000000000004" },
          bot_require_code_grant: false,
        }),
    }),
    providerFixture({
      user: async () =>
        Response.json({
          id: "1550000000000000004",
          bot: true,
          username: "Other",
          avatar: null,
        }),
    }),
  ]) {
    assert.equal(
      (
        await createDiscordProfileUpdater(fixture.request)(
          token,
          lease(),
          edit,
          () => true,
        )
      ).status,
      "revoked",
    );
    assert.equal(
      fixture.calls.filter((call) => call.method === "PATCH").length,
      0,
    );
  }
});

test("rotation during ownership verification fences the PATCH; a late PATCH response cannot report success", async () => {
  for (const phase of ["verify", "patch"]) {
    const wait = gate();
    let current = true;
    const f = providerFixture(
      phase === "verify"
        ? {
            user: async () => {
              wait.enter();
              await wait.hold;
              return Response.json({
                id: botUserId,
                bot: true,
                username: "Old",
                avatar: null,
              });
            },
          }
        : {
            patch: async () => {
              wait.enter();
              await wait.hold;
              return Response.json({
                id: botUserId,
                bot: true,
                username: "Changed",
                avatar: null,
              });
            },
          },
    );
    const result = createDiscordProfileUpdater(f.request)(
      token,
      lease(),
      edit,
      () => current,
    );
    await wait.entered;
    current = false;
    wait.release();
    assert.equal((await result).status, "changed");
    assert.equal(
      f.calls.filter((call) => call.method === "PATCH").length,
      phase === "verify" ? 0 : 1,
    );
  }
});

test("fractional 429 cooldown is derived from Discord, spans rotations, and never retries PATCH", async () => {
  let time = 10000;
  const f = providerFixture({
    patch: async () =>
      Response.json(
        { retry_after: 2.25, global: true, message: token },
        {
          status: 429,
          headers: { "retry-after": "1", "x-ratelimit-reset-after": "2" },
        },
      ),
  });
  const update = createDiscordProfileUpdater(f.request, () => time),
    identity = lease();
  assert.deepEqual(await update(token, identity, edit, () => true), {
    status: "rate-limited",
    retryAfterSeconds: 2.25,
  });
  assert.equal(f.calls.length, 3);
  assert.deepEqual(
    await update(
      token,
      { ...identity, credentialGeneration: 2 },
      { ...edit, credentialGeneration: 2 },
      () => true,
    ),
    { status: "rate-limited", retryAfterSeconds: 2.25 },
  );
  assert.equal(f.calls.length, 3);
  time += 2250;
  await update(token, identity, edit, () => true);
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 2);
});

test("verification 429, exhausted success bucket and malformed/unbounded cooldowns prevent a mutation", async () => {
  for (const delay of [0.125, 0, -3, "not-a-number", 31536001]) {
    const f = providerFixture({
      application: async () =>
        Response.json({ retry_after: delay }, { status: 429 }),
    });
    const result = await createDiscordProfileUpdater(f.request)(
      token,
      lease(),
      edit,
      () => true,
    );
    assert.equal(result.status, "rate-limited");
    if (result.status === "rate-limited")
      assert.equal(result.retryAfterSeconds, delay === 0.125 ? 0.125 : 3600);
    assert.equal(f.calls.length, 1);
  }
  const malformed = providerFixture({
    application: async () => Response.json(null, { status: 429 }),
  });
  assert.deepEqual(
    await createDiscordProfileUpdater(malformed.request)(
      token,
      lease(),
      edit,
      () => true,
    ),
    { status: "rate-limited", retryAfterSeconds: 3600 },
  );
  const f = providerFixture({
    user: async () =>
      Response.json(
        { id: botUserId, bot: true, username: "Old", avatar: null },
        {
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset-after": "0.75",
          },
        },
      ),
  });
  assert.equal(
    (
      await createDiscordProfileUpdater(f.request)(
        token,
        lease(),
        edit,
        () => true,
      )
    ).status,
    "rate-limited",
  );
  assert.equal(f.calls.length, 2);
});

test("401/403/400/network/5xx profile failures are sanitized and mutations are never automatically replayed", async () => {
  for (const [status, expected] of [
    [401, "revoked"],
    [403, "unsupported"],
    [400, "invalid"],
    [500, "uncertain"],
  ] as const) {
    const f = providerFixture({
      patch: async () =>
        Response.json({ message: token, ownerId: owner }, { status }),
    });
    assert.deepEqual(
      await createDiscordProfileUpdater(f.request)(
        token,
        lease(),
        edit,
        () => true,
      ),
      { status: expected },
    );
    assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 1);
  }
  const f = providerFixture({
    patch: async () => {
      throw Error("private diagnostic " + token);
    },
  });
  assert.deepEqual(
    await createDiscordProfileUpdater(f.request)(
      token,
      lease(),
      edit,
      () => true,
    ),
    { status: "uncertain" },
  );
  assert.equal(f.calls.length, 3);
});

test("concurrent profile mutations are rejected before reads, without an unbounded SDK queue", async () => {
  const wait = gate(),
    f = providerFixture({
      patch: async () => {
        wait.enter();
        await wait.hold;
        return Response.json({
          id: botUserId,
          bot: true,
          username: "Changed",
          avatar: null,
        });
      },
    });
  const update = createDiscordProfileUpdater(f.request),
    identity = lease(),
    first = update(token, identity, edit, () => true);
  await wait.entered;
  assert.deepEqual(await update(token, identity, edit, () => true), {
    status: "busy",
  });
  wait.release();
  assert.equal((await first).status, "updated");
  assert.equal(f.calls.length, 3);
});

test(
  "profile transport deadline aborts a pending PATCH with an uncertain outcome and no replay",
  { timeout: 7000 },
  async () => {
    const f = providerFixture();
    let patches = 0;
    const request: typeof fetch = async (url, init) => {
      if (init?.method !== "PATCH") return f.request(url, init);
      patches++;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init.signal!;
        signal.addEventListener(
          "abort",
          () => reject(Error("private timed-out transport " + token)),
          { once: true },
        );
      });
    };
    // Unlike a real HTTP socket, the synthetic pending transport has no active
    // handle. Keep this test alive while AbortSignal's unref'ed timer expires.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      assert.deepEqual(
        await createDiscordProfileUpdater(request)(
          token,
          lease(),
          edit,
          () => true,
        ),
        { status: "uncertain" },
      );
      assert.equal(patches, 1);
    } finally {
      clearInterval(keepAlive);
    }
  },
);

test("cooldown/active identity capacity stays bounded and global cooldown denies another application", async () => {
  const wait = gate(),
    f = providerFixture({
      application: async () => {
        await wait.hold;
        return Response.json({
          id: applicationId,
          name: "Fixture",
          bot: { id: botUserId },
          owner: { id: human },
          bot_require_code_grant: false,
        });
      },
    }),
    update = createDiscordProfileUpdater(f.request);
  const pending = Array.from({ length: 160 }, (_item, index) =>
    update(
      token,
      {
        ...lease(),
        applicationId: String(1550000000000010000n + BigInt(index)),
      },
      edit,
      () => true,
    ),
  );
  assert.deepEqual(await update(token, lease(), edit, () => true), {
    status: "unavailable",
  });
  assert.equal(f.calls.length, 160);
  wait.release();
  await Promise.all(pending);
  const rate = providerFixture({
      patch: async () =>
        Response.json({ retry_after: 2, global: true }, { status: 429 }),
    }),
    limited = createDiscordProfileUpdater(rate.request, () => 1000);
  await limited(token, lease(), edit, () => true);
  assert.deepEqual(
    await limited(
      token,
      { ...lease(), applicationId: "1550000000000000009" },
      edit,
      () => true,
    ),
    { status: "rate-limited", retryAfterSeconds: 2 },
  );
  assert.equal(rate.calls.length, 3);
});

test("service rejects cross-owner/reserved identities/stale generation and defaults to useful unsupported fallback", async () => {
  const f = serviceFixture();
  try {
    const identity = await f.connect();
    assert.deepEqual(
      await f.service.profile(f.context, identity.identityId, edit),
      { status: "unsupported" },
    );
    assert.deepEqual(
      await f.service.profile(f.context, identity.identityId, {
        ...edit,
        credentialGeneration: 2,
      }),
      { status: "changed" },
    );
    await assert.rejects(
      f.service.profile(
        { ...f.context, ownerId: "another-owner" },
        identity.identityId,
        edit,
      ),
    );
    await assert.rejects(f.service.profile(f.context, randomUUID(), edit));
    f.deactivate();
    await assert.rejects(
      f.service.profile(f.context, identity.identityId, edit),
    );
  } finally {
    f.close();
  }
});

test("disconnect during in-flight profile preserves revocation and never refreshes old branding; current 401 revokes", async () => {
  const wait = gate(),
    f = serviceFixture(async () => {
      wait.enter();
      await wait.hold;
      return { status: "updated", brand: { ...brand, displayName: "Late" } };
    });
  try {
    const identity = await f.connect(),
      result = f.service.profile(f.context, identity.identityId, edit);
    await wait.entered;
    await f.service.disconnect(f.context, identity.identityId);
    wait.release();
    assert.deepEqual(await result, { status: "changed" });
    assert.equal(f.store.get(owner, identity.identityId).status, "revoked");
    assert.equal(
      f.store.public(owner, identity.identityId).displayName,
      "Original",
    );
  } finally {
    wait.release();
    f.close();
  }
  const revoked = serviceFixture(async () => ({ status: "revoked" }));
  try {
    const identity = await revoked.connect();
    assert.deepEqual(
      await revoked.service.profile(revoked.context, identity.identityId, edit),
      { status: "revoked" },
    );
    assert.equal(
      revoked.store.get(owner, identity.identityId).status,
      "revoked",
    );
    assert.equal(
      revoked.store.get(owner, identity.identityId).credentialGeneration,
      2,
    );
  } finally {
    revoked.close();
  }
});

test("a stale profile 401 after rotation cannot revoke the verified replacement", async () => {
  const wait = gate(),
    f = serviceFixture(async () => {
      wait.enter();
      await wait.hold;
      return { status: "revoked" };
    });
  try {
    const identity = await f.connect(),
      result = f.service.profile(f.context, identity.identityId, edit);
    await wait.entered;
    await f.service.rotate(f.context, identity.identityId, {
      token: "synthetic-private-replacement-profile-token",
      consent: true,
    });
    wait.release();
    assert.deepEqual(await result, { status: "changed" });
    const replacement = f.store.get(owner, identity.identityId);
    assert.equal(replacement.status, "ready");
    assert.equal(replacement.credentialGeneration, 2);
  } finally {
    wait.release();
    f.close();
  }
});

test("profile route enforces session/origin/CSRF, schema/body bounds and sanitized errors", async () => {
  let throwPrivate = false;
  const f = serviceFixture(async () => {
      if (throwPrivate) throw Error(token);
      return { status: "updated", brand: { ...brand, displayName: "Changed" } };
    }),
    app = Fastify({ logger: false }),
    csrf = "c".repeat(48),
    origin = "https://bots.camelai.com";
  registerByobRoutes(app, {
    service: f.service,
    origin,
    authorize: (req) => {
      if (req.headers.cookie !== "fixture=owner")
        throw Object.assign(Error("Sign in"), { statusCode: 401 });
      return { owner, csrf };
    },
  });
  try {
    const identity = await f.connect(),
      url = `/api/bots/${f.context.projectId}/byob/${identity.identityId}/profile`,
      headers = { origin, cookie: "fixture=owner", "x-csrf-token": csrf };
    for (const [badHeaders, status] of [
      [{ origin }, 401],
      [{ ...headers, origin: "https://attacker.invalid" }, 403],
      [{ ...headers, "x-csrf-token": "wrong" }, 403],
      [{ ...headers, "sec-fetch-site": "cross-site" }, 403],
    ] as const)
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url,
            headers: badHeaders,
            payload: edit,
          })
        ).statusCode,
        status,
      );
    for (const payload of [
      { ...edit, ownerId: "other" },
      { ...edit, avatar: "https://169.254.169.254/" },
      { ...edit, avatar: "x".repeat(PROFILE_BODY_LIMIT) },
    ])
      assert.equal(
        (await app.inject({ method: "POST", url, headers, payload }))
          .statusCode,
        400,
      );
    const saved = await app.inject({
      method: "POST",
      url,
      headers,
      payload: edit,
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().status, "updated");
    assert.equal(saved.headers["cache-control"], "no-store, max-age=0");
    throwPrivate = true;
    const failed = await app.inject({
      method: "POST",
      url,
      headers,
      payload: edit,
    });
    assert.equal(failed.json().status, "uncertain");
    assert(!failed.body.includes(token));
    assert(!failed.body.includes("secretRef"));
  } finally {
    await app.close();
    f.close();
  }
});

test("profile-only Unix request allowance preserves normal-method limits and runner scope validation", async () => {
  const f = await trustedPlatformFixture();
  try {
    const identity = (await f.endpoint.call({
      method: "identity.connect",
      scope: f.scope,
      payload: { applicationId, token, consent: true },
    })) as { identityId: string };
    const large = image(
      Buffer.concat([
        png.subarray(0, -12),
        Buffer.alloc(16000),
        png.subarray(-12),
      ]),
    );
    const input = {
      method: "identity.profile" as const,
      scope: f.scope,
      payload: {
        identityId: identity.identityId,
        input: { ...edit, avatar: large },
      },
    };
    assert(Buffer.byteLength(JSON.stringify(input)) > 8192);
    assert.equal(discordPlatformRequestLimit(input), PROFILE_BODY_LIMIT);
    assert.deepEqual(await f.endpoint.call(input), { status: "unsupported" });
    await assert.rejects(
      f.endpoint.call({ ...input, scope: { ...f.scope, ownerId: "other" } }),
    );
    await assert.rejects(
      f.endpoint.call({
        method: "identity.list",
        scope: f.scope,
        payload: large,
      }),
    );
    assert.equal(
      discordPlatformRequestLimit({ method: "identity.list", scope: f.scope }),
      8192,
    );
    assert.equal(f.sdk.clients[0].edits.length, 0);
  } finally {
    await f.close();
  }
});
