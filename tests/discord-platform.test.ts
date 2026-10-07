import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:net";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createApp } from "../server/app.ts";
import { HostingProvider } from "../server/hosting.ts";
import { EncryptedSqliteSecretBackend } from "../server/byob-vault.ts";
import { DiscordRouting } from "../runner/discord-routing.ts";
import type { IdentityRuntimeIdentity } from "../server/byob-service.ts";
const origin = "http://127.0.0.1:4310",
  applicationId = "1550000000000000002",
  botUserId = "1550000000000000003",
  guildId = "1550000000000000004",
  channelId = "1550000000000000005",
  managedApp = "1550000000000000006",
  token = "synthetic-private-integration-token";
async function fixture(
  enabled: boolean | "managed" = true,
  fixtureOrigin = origin,
  assets?: { js: string; css: string },
) {
  const root = mkdtempSync(join(tmpdir(), "discord-platform-")),
    path = join(root, "control.sqlite");
  const secretDb = new DatabaseSync(path),
    backend = new EncryptedSqliteSecretBackend(secretDb, Buffer.alloc(32, 7));
  const registry = new DatabaseSync(join(root, "runner-registry.sqlite"));
  let control: Awaited<ReturnType<typeof createApp>>;
  let humanAllowed = true;
  let vaultFailure = false,
    archiveFailure = false;
  const failedFences = new Set<string>(),
    fenceAttempts: string[] = [],
    archiveAttempts: string[] = [];
  const originalRemove = backend.remove.bind(backend);
  backend.remove = async (ref, scope) => {
    if (vaultFailure)
      throw Error("synthetic private vault diagnostic " + token);
    await originalRemove(ref, scope);
  };
  const hosting = new HostingProvider("mock");
  hosting.archive = async (bot) => {
    archiveAttempts.push(bot.id);
    if (archiveFailure) throw Error("synthetic archive failure");
    return { owner: bot.owner, bot: bot.id, archived: true, retained: true };
  };
  const ready = new Map<string, number>();
  const managedIdentityId = randomUUID();
  const runtime = {
    fence(id: string, generation: number) {
      if ((ready.get(id) ?? 0) < generation) ready.delete(id);
    },
    async stop(id: string, generation: number) {
      this.fence(id, generation);
    },
    async start(
      lease: IdentityRuntimeIdentity,
      credential: <T>(consume: (token: string) => Promise<T>) => Promise<T>,
    ) {
      await credential(async (value) => {
        assert.equal(value, token);
      });
      ready.set(lease.identityId, lease.credentialGeneration);
    },
    ready(id: string, generation: number) {
      return ready.get(id) === generation;
    },
  };
  const routing = new DiscordRouting(registry, {
    projectActive(scope) {
      try {
        control.store.assertActive({
          owner: scope.ownerId,
          id: scope.projectId,
        });
        return true;
      } catch {
        return false;
      }
    },
    releaseHash: () => "a".repeat(64),
    releaseManifest: () => undefined,
    identity(scope, id) {
      const identity = control.discordPlatform.projectIdentity!(scope);
      if (identity.identityId !== id) throw Error("Not selected");
      return identity;
    },
    async verifyInstallation(_scope, _identity, guild, channels) {
      return {
        expiresAt: Date.now() + 300000,
        channels: channels.map((channelId) => ({
          guildId: guild,
          channelId,
          type: "guild-text" as const,
          permissions: "3072",
        })),
      };
    },
    channelPermissions: async () => "3072",
  });
  const originalFence = routing.fenceProject.bind(routing);
  routing.fenceProject = (scope) => {
    fenceAttempts.push(scope.projectId);
    if (failedFences.has(scope.projectId))
      throw Error("synthetic private bridge diagnostic " + token);
    originalFence(scope);
  };
  control = await createApp({
    hosting,
    dataPath: path,
    fixture: true,
    publicOrigin: fixtureOrigin,
    discordPlatform: enabled
      ? {
          secretBackend: enabled === "managed" ? undefined : backend,
          runtime: enabled === "managed" ? undefined : runtime,
          managedIdentity:
            enabled === "managed"
              ? () => ({
                  identityId: managedIdentityId,
                  kind: "managed",
                  applicationId: managedApp,
                  botUserId: managedApp,
                  status: "ready",
                  credentialGeneration: 1,
                })
              : undefined,
          bindings: routing,
          reservedApplicationIds: [managedApp],
          async authorizeInstallation(_scope, guild, channel) {
            if (!humanAllowed || guild !== guildId || channel !== channelId)
              throw Error("Human authority denied");
          },
          provider:
            enabled === "managed"
              ? undefined
              : {
                  async verify(value, app, _owner) {
                    if (value !== token) throw Error("Invalid synthetic token");
                    return {
                      applicationId: app,
                      installable: true,
                      botUserId,
                      brand: {
                        displayName: "Customer bot",
                        applicationName: "Customer app",
                        avatarUrl: null,
                      },
                    };
                  },
                  async installation() {
                    return { status: "ready" };
                  },
                },
        }
      : undefined,
  });
  if (assets) {
    control.app.get("/integration", async (_request, reply) =>
      reply
        .type("text/html")
        .send(
          '<html><head><link rel="stylesheet" href="/integration.css"></head><body><div id="root"></div><script type="module" src="/integration.js"></script></body></html>',
        ),
    );
    control.app.get("/integration.js", async (_request, reply) =>
      reply.type("text/javascript").send(assets.js),
    );
    control.app.get("/integration.css", async (_request, reply) =>
      reply.type("text/css").send(assets.css),
    );
  }
  const login = await control.app.inject({
    method: "POST",
    url: "/api/login",
    payload: {},
    headers: { origin: fixtureOrigin },
  });
  const headers = {
    origin: fixtureOrigin,
    cookie: String(login.headers["set-cookie"]).split(";")[0],
    "x-csrf-token": login.json().csrf,
    "idempotency-key": randomUUID(),
  };
  const owner = login.json().owner;
  return {
    ...control,
    headers,
    owner,
    runtime,
    routing,
    archiveAttempts,
    fenceAttempts,
    failFence: (id: string) => {
      failedFences.add(id);
    },
    recoverFence: (id: string) => {
      failedFences.delete(id);
    },
    failVault: () => {
      vaultFailure = true;
    },
    recoverVault: () => {
      vaultFailure = false;
    },
    failArchive: () => {
      archiveFailure = true;
    },
    recoverArchive: () => {
      archiveFailure = false;
    },
    denyHuman: () => {
      humanAllowed = false;
    },
    async close() {
      await control.app.close();
      backend.close();
      secretDb.close();
      registry.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("app advertises Discord features unavailable and mounts no private intake by default", async () => {
  const f = await fixture(false);
  try {
    const project = f.store.create(f.owner, "Default");
    assert(
      !String(
        (await f.app.inject({ url: "/api/session", headers: f.headers }))
          .headers["content-security-policy"],
      ).includes("cdn.discordapp.com"),
    );
    assert.deepEqual(
      (await f.app.inject({ url: "/api/session", headers: f.headers })).json()
        .discordFeatures,
      { byob: false, bindings: false, managedIdentity: false },
    );
    assert.equal(
      (
        await f.app.inject({
          url: `/api/bots/${project.id}/byob/private-entry`,
          headers: f.headers,
        })
      ).statusCode,
      404,
    );
  } finally {
    await f.close();
  }
});
test("managed bindings work independently with approved authority and bridge but no BYOB backend", async () => {
  const f = await fixture("managed");
  try {
    const project = f.store.create(f.owner, "Managed only");
    const root = `/api/bots/${project.id}`;
    assert.deepEqual(
      (await f.app.inject({ url: "/api/session", headers: f.headers })).json()
        .discordFeatures,
      { byob: false, bindings: true, managedIdentity: true },
    );
    assert.equal(
      (
        await f.app.inject({
          url: root + "/byob/private-entry",
          headers: f.headers,
        })
      ).statusCode,
      404,
    );
    const state = (
      await f.app.inject({
        url: root + "/discord-identity",
        headers: f.headers,
      })
    ).json();
    const selected = await f.app.inject({
      method: "POST",
      url: root + "/discord-identity",
      headers: f.headers,
      payload: { identityId: state.managedIdentity.identityId },
    });
    assert.equal(selected.statusCode, 200);
    assert.equal(
      f.discordPlatform.identityCurrent!({ ...state.managedIdentity }),
      true,
    );
    assert.equal(
      f.discordPlatform.identityCurrent!({
        ...state.managedIdentity,
        credentialGeneration: 2,
      }),
      false,
    );
    const proof = await f.app.inject({
      method: "POST",
      url: root + "/discord-bindings/proof",
      headers: f.headers,
      payload: { guildId, channelIds: [channelId], defaultMessages: true },
    });
    assert.equal(proof.statusCode, 200);
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: root + "/discord-bindings",
          headers: f.headers,
          payload: proof.json(),
        })
      ).statusCode,
      200,
    );
    f.denyHuman();
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: root + "/discord-bindings/proof",
          headers: f.headers,
          payload: { guildId, channelIds: [channelId], defaultMessages: false },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: root + "/delete",
          headers: f.headers,
          payload: { confirmName: project.name, acknowledgeRetention: true },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      f.discordPlatform.identityCurrent!({ ...state.managedIdentity }),
      true,
    );
  } finally {
    await f.close();
  }
});
test("wired app persists selected reusable identity and fences only deleted project bindings", async () => {
  const f = await fixture();
  try {
    const a = f.store.create(f.owner, "A"),
      b = f.store.create(f.owner, "B"),
      other = f.store.create("another-owner", "Other");
    const url = (id: string, suffix: string) => `/api/bots/${id}/${suffix}`;
    const post = (
      id: string,
      suffix: string,
      payload: Record<string, unknown>,
      headers: Record<string, string> = f.headers,
    ) =>
      f.app.inject({ method: "POST", url: url(id, suffix), payload, headers });
    const connect = await post(a.id, "byob", {
      applicationId,
      token,
      consent: true,
    });
    assert.equal(connect.statusCode, 200);
    assert(
      String(connect.headers["content-security-policy"]).includes(
        "img-src 'self' data: https://cdn.discordapp.com;",
      ),
    );
    const identity = connect.json();
    for (const forbidden of [token, "secretRef", "ownerId"])
      assert(!connect.body.includes(forbidden));
    assert.equal(
      (await f.app.inject({ url: url(a.id, "byob") })).statusCode,
      401,
    );
    assert.equal(
      (
        await post(other.id, "discord-identity", {
          identityId: identity.identityId,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await post(
          a.id,
          "discord-identity",
          { identityId: identity.identityId },
          { ...f.headers, "x-csrf-token": "wrong" },
        )
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await post(
          a.id,
          "discord-identity",
          { identityId: identity.identityId },
          { ...f.headers, origin: "https://evil.invalid" },
        )
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await post(
          a.id,
          "discord-identity",
          { identityId: identity.identityId },
          { ...f.headers, "sec-fetch-site": "cross-site" },
        )
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await post(a.id, "byob", {
          applicationId: managedApp,
          token,
          consent: true,
        })
      ).statusCode,
      400,
    );
    const stranger = f.discordPlatform.byob!.store.reserve(
      "another-owner",
      "1550000000000000007",
      botUserId,
      { displayName: "Other", applicationName: "Other", avatarUrl: null },
    );
    assert.equal(
      (
        await post(a.id, "discord-identity", {
          identityId: stranger.identityId,
        })
      ).statusCode,
      400,
    );
    for (const project of [a, b]) {
      assert.equal(
        (
          await post(project.id, "discord-identity", {
            identityId: identity.identityId,
          })
        ).statusCode,
        200,
      );
      assert.equal(
        (
          await f.app.inject({
            url: url(project.id, "discord-identity"),
            headers: f.headers,
          })
        ).json().selectedIdentityId,
        identity.identityId,
      );
      const proof = await post(project.id, "discord-bindings/proof", {
        guildId,
        channelIds: [channelId],
        defaultMessages: project.id === a.id,
      });
      assert.equal(proof.statusCode, 200);
      assert.equal(
        (await post(project.id, "discord-bindings", proof.json())).statusCode,
        200,
      );
      assert.equal(
        (await post(project.id, "discord-bindings", proof.json())).statusCode,
        403,
      );
    }
    const replacement = (
      await post(b.id, "byob", {
        applicationId: "1550000000000000008",
        token,
        consent: true,
      })
    ).json();
    await post(b.id, "discord-identity", {
      identityId: replacement.identityId,
    });
    assert.equal(
      (
        await f.app.inject({
          url: url(b.id, "discord-bindings"),
          headers: f.headers,
        })
      ).json().bindings[0].usable,
      false,
    );
    const replacementProof = await post(b.id, "discord-bindings/proof", {
      guildId,
      channelIds: [channelId],
      defaultMessages: false,
    });
    assert.equal(replacementProof.statusCode, 200);
    await post(b.id, "discord-identity", { identityId: identity.identityId });
    assert.equal(
      (await post(b.id, "discord-bindings", replacementProof.json()))
        .statusCode,
      403,
    );
    const privatePage = await f.app.inject({
      url: url(a.id, "byob/private-entry"),
      headers: f.headers,
    });
    assert(privatePage.body.includes('type="password"'));
    assert(
      privatePage.headers["content-security-policy"]?.includes(
        "frame-ancestors 'self'",
      ),
    );
    assert(!privatePage.body.includes(token));
    assert(
      !String(privatePage.headers["content-security-policy"]).includes(
        "cdn.discordapp.com",
      ),
    );
    const removed = await post(a.id, "delete", {
      confirmName: "A",
      acknowledgeRetention: true,
    });
    assert.equal(removed.statusCode, 200);
    assert.equal(
      (
        await f.app.inject({
          url: url(a.id, "discord-identity"),
          headers: f.headers,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (await f.app.inject({ url: url(a.id, "byob"), headers: f.headers }))
        .statusCode,
      400,
    );
    const remaining = await f.app.inject({
      url: url(b.id, "discord-bindings"),
      headers: f.headers,
    });
    assert.equal(remaining.statusCode, 200);
    assert.equal(remaining.json().bindings[0].usable, true);
    assert.equal(
      f.discordPlatform.byob!.getAuthorizedIdentity(
        { ownerId: f.owner, projectId: b.id },
        identity.identityId,
      ).status,
      "ready",
    );
    assert(f.runtime.ready(identity.identityId, identity.credentialGeneration));
    assert.equal(
      (
        f.store.db
          .prepare(
            "SELECT count(*) n FROM discord_project_identities WHERE project=?",
          )
          .get(a.id) as { n: number }
      ).n,
      0,
    );
    assert.equal(
      (
        f.store.db
          .prepare(
            "SELECT identity FROM discord_project_identities WHERE project=?",
          )
          .get(b.id) as { identity: string }
      ).identity,
      identity.identityId,
    );
    f.denyHuman();
    assert.equal(
      (
        await post(b.id, "discord-bindings/proof", {
          guildId,
          channelIds: [channelId],
          defaultMessages: false,
        })
      ).statusCode,
      403,
    );
  } finally {
    await f.close();
  }
});

test("optional vault/bridge failures retain sanitized retries while core archive, other fences and shutdown proceed", async () => {
  const f = await fixture();
  let closed = false;
  try {
    const a = f.store.create(f.owner, "Failed bridge"),
      b = f.store.create(f.owner, "Shared survivor"),
      c = f.store.create(f.owner, "Other fence"),
      spare = f.store.create(f.owner, "Vault cleanup");
    const connect = async (projectId: string, app = applicationId) =>
      (
        await f.app.inject({
          method: "POST",
          url: `/api/bots/${projectId}/byob`,
          headers: f.headers,
          payload: { applicationId: app, token, consent: true },
        })
      ).json();
    const identity = await connect(a.id),
      obsolete = await connect(spare.id, "1550000000000000008");
    for (const project of [a, b]) {
      await f.app.inject({
        method: "POST",
        url: `/api/bots/${project.id}/discord-identity`,
        headers: f.headers,
        payload: { identityId: identity.identityId },
      });
      const proof = (
        await f.app.inject({
          method: "POST",
          url: `/api/bots/${project.id}/discord-bindings/proof`,
          headers: f.headers,
          payload: {
            guildId,
            channelIds: [channelId],
            defaultMessages: project.id === a.id,
          },
        })
      ).json();
      assert.equal(
        (
          await f.app.inject({
            method: "POST",
            url: `/api/bots/${project.id}/discord-bindings`,
            headers: f.headers,
            payload: proof,
          })
        ).statusCode,
        200,
      );
    }
    f.failVault();
    const disconnect = await f.app.inject({
      method: "POST",
      url: `/api/bots/${spare.id}/byob/${obsolete.identityId}/disconnect`,
      headers: f.headers,
      payload: { confirm: true },
    });
    assert.equal(disconnect.statusCode, 200);
    assert(disconnect.json().cleanupPending > 0);
    assert(!disconnect.body.includes(token));
    f.failFence(a.id);
    f.failArchive();
    const removed = await f.app.inject({
      method: "POST",
      url: `/api/bots/${a.id}/delete`,
      headers: f.headers,
      payload: { confirmName: a.name, acknowledgeRetention: true },
    });
    assert.equal(removed.statusCode, 202);
    assert.equal(removed.json().status, "runtime-pending");
    assert.equal(removed.json().discordCleanupPending, true);
    assert(!removed.body.includes(token));
    assert(f.archiveAttempts.includes(a.id));
    assert(f.store.deletion(a.id, f.owner));
    assert.throws(() => f.store.get(a.id, f.owner));
    assert.equal(
      f.discordPlatform.cleanupPending({ ownerId: f.owner, projectId: a.id }),
      true,
    );
    f.store.archive(c.id, f.owner);
    f.recoverArchive();
    // Even a thrown optional vault reconciliation must not skip core retries or
    // later project fences, or expose its private diagnostic to callers.
    const originalReconcile = f.discordPlatform.byob!.reconcile.bind(
      f.discordPlatform.byob,
    );
    f.discordPlatform.byob!.reconcile = async () => {
      throw Error("private provider diagnostic " + token);
    };
    await f.reconcileDeletions();
    assert.equal(f.store.deletion(a.id, f.owner)!.status, "archived");
    assert.equal(f.store.deletion(c.id, f.owner)!.status, "archived");
    assert(f.archiveAttempts.includes(c.id));
    assert(f.fenceAttempts.includes(c.id));
    assert.equal(
      f.discordPlatform.cleanupPending({ ownerId: f.owner, projectId: c.id }),
      false,
    );
    const pending = (
      await f.app.inject({ url: "/api/deletions", headers: f.headers })
    ).json();
    assert.equal(
      pending.find((item: { id: string }) => item.id === a.id)
        .discordCleanupPending,
      true,
    );
    assert(!JSON.stringify(pending).includes(token));
    assert.equal(
      f.discordPlatform.byob!.getAuthorizedIdentity(
        { ownerId: f.owner, projectId: b.id },
        identity.identityId,
      ).status,
      "ready",
    );
    assert.equal(
      (
        await f.app.inject({
          url: `/api/bots/${b.id}/discord-bindings`,
          headers: f.headers,
        })
      ).json().bindings[0].usable,
      true,
    );
    f.discordPlatform.byob!.reconcile = originalReconcile;
    f.recoverVault();
    f.recoverFence(a.id);
    await f.reconcileDeletions();
    assert.equal(
      f.discordPlatform.cleanupPending({ ownerId: f.owner, projectId: a.id }),
      false,
    );
    assert.equal(
      (await f.discordPlatform.reconcile())!.identityCleanupPending,
      0,
    );
    assert.equal(
      (
        f.store.db
          .prepare("SELECT count(*) n FROM byob_secrets WHERE state='cleanup'")
          .get() as { n: number }
      ).n,
      0,
    );
    let builderClosed = false,
      storeClosed = false;
    const originalBuilderClose = f.service.builder.close.bind(
        f.service.builder,
      ),
      originalStoreClose = f.store.close.bind(f.store);
    f.service.builder.close = async () => {
      builderClosed = true;
      await originalBuilderClose();
    };
    f.store.close = () => {
      storeClosed = true;
      originalStoreClose();
    };
    f.discordPlatform.close = async () => {
      throw Error("private cleanup diagnostic " + token);
    };
    await f.close();
    closed = true;
    assert(builderClosed);
    assert(storeClosed);
    assert.throws(() => f.store.db.prepare("SELECT 1"));
  } finally {
    if (!closed) await f.close();
  }
});

test(
  "real mounted main UI uses server feature flags, isolated intake, saved selection and verified bindings",
  {
    timeout: 30000,
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const compiled = await build({
      entryPoints: ["web/main.tsx"],
      bundle: true,
      write: false,
      outfile: "/tmp/discord-integration-ui.js",
      platform: "browser",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    const assets = {
      js: compiled.outputFiles!.find((f) => f.path.endsWith(".js"))!.text,
      css: compiled.outputFiles!.find((f) => f.path.endsWith(".css"))!.text,
    };
    const portServer = createServer();
    await new Promise<void>((resolve) =>
      portServer.listen(0, "127.0.0.1", resolve),
    );
    const port = (portServer.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) =>
      portServer.close((error) => (error ? reject(error) : resolve())),
    );
    const browserOrigin = `http://127.0.0.1:${port}`;
    const f = await fixture(true, browserOrigin, assets);
    const project = f.store.create(f.owner, "UI project");
    await f.app.listen({ host: "127.0.0.1", port });
    const browser = await chromium.launch({
      headless: true,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    const context = await browser.newContext(),
      page = await context.newPage();
    const cookie = f.headers.cookie.split("=");
    await context.addCookies([
      { name: cookie[0], value: cookie[1], url: browserOrigin },
    ]);
    const errors: string[] = [],
      genericBodies: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        !request.url().endsWith(`/api/bots/${project.id}/byob`)
      )
        genericBodies.push(request.postData() ?? "");
    });
    try {
      await page.route("**/api/bots/*/discord-directory**", async (route) => {
        await route.fulfill({
          json: new URL(route.request().url()).pathname.endsWith("/channels")
            ? { channels: [{ id: channelId, name: "general" }] }
            : {
                servers: [{ id: guildId, name: "Test server" }],
                authorizationRequired: false,
                expiresAt: Date.now() + 300000,
              },
        });
      });
      await page.goto(browserOrigin + "/integration");
      await page
        .locator("nav button")
        .filter({ hasText: project.name })
        .click();
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.getByRole("button", { name: "Discord setup" }).click();
      await page
        .getByRole("button", { name: "Connect my Discord application" })
        .click();
      const frame = page.frameLocator(
        'iframe[title="Private Discord credential"]',
      );
      await frame.getByLabel("Discord application ID").fill(applicationId);
      await frame.getByLabel("Bot token").fill(token);
      await frame.getByRole("checkbox").check();
      await frame
        .getByRole("button", { name: "Save private credential" })
        .click();
      await frame
        .getByRole("status")
        .filter({ hasText: "Identity verified" })
        .waitFor();
      assert.equal(await frame.getByLabel("Bot token").inputValue(), "");
      await page
        .getByRole("button", { name: "Close private form and refresh" })
        .click();
      await page
        .getByRole("button", { name: "Use this verified identity" })
        .click();
      await expect(
        page.getByRole("button", { name: "Selected for this project" }),
      ).toBeDisabled();
      await page
        .getByLabel("Discord server", { exact: true })
        .selectOption(guildId);
      await page
        .getByLabel("Discord channels", { exact: true })
        .selectOption(channelId);
      await page
        .getByRole("button", { name: "Authorize server and channels" })
        .click();
      await expect(
        page.getByRole("button", { name: "Disconnect this connection" }),
      ).toBeVisible();
      assert(!genericBodies.join("").includes(token));
      assert(
        !(await page.evaluate(
          (value) =>
            JSON.stringify({
              local: localStorage,
              session: sessionStorage,
              html: document.body.innerHTML,
            }).includes(value),
          token,
        )),
      );
      await page.reload();
      await page
        .locator("nav button")
        .filter({ hasText: project.name })
        .click();
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.getByRole("button", { name: "Discord setup" }).click();
      await expect(
        page.getByRole("button", { name: "Selected for this project" }),
      ).toBeDisabled();
      await page
        .getByRole("button", { name: "Disconnect this connection" })
        .click();
      await page.getByText(/Server .*Disconnected/).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await f.close();
    }
  },
);
