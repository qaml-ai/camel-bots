import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { DatabaseSync } from "node:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { chromium } from "@playwright/test";
import { registerByobRoutes } from "../server/byob-routes.ts";
import { ByobIdentityService } from "../server/byob-service.ts";
import { ByobIdentityStore } from "../server/byob-store.ts";
import {
  ByobCredentialVault,
  EncryptedSqliteSecretBackend,
} from "../server/byob-vault.ts";
import { discordOwner } from "../server/auth-discord.ts";
const owner = discordOwner("1550000000000000001"),
  appId = "1550000000000000002",
  botId = "1550000000000000003",
  token = "synthetic-private-http-token",
  csrf = "a".repeat(48),
  projectId = randomUUID();
function fixture(origin = "https://bots.camelai.com") {
  const db = new DatabaseSync(":memory:"),
    store = new ByobIdentityStore(db),
    backend = new EncryptedSqliteSecretBackend(db, randomBytes(32)),
    vault = new ByobCredentialVault(db, backend);
  let error = false,
    verified = 0;
  const service = new ByobIdentityService(
    store,
    vault,
    {
      async verify(value, applicationId, ownerId) {
        verified++;
        if (
          error ||
          value !== token ||
          applicationId !== appId ||
          ownerId !== owner
        )
          throw Error("Provider diagnostic " + value);
        return {
          applicationId,
          botUserId: botId,
          brand: {
            displayName: "My HTTP bot",
            applicationName: "My application",
            avatarUrl: null,
          },
          installable: true,
        };
      },
      async installation() {
        return { status: "ready" };
      },
    },
    {
      fence() {},
      async stop() {},
      async start(_identity, credential) {
        await credential(async () => {});
      },
      ready: () => true,
    },
    {
      assertProject(ownerId, id) {
        if (ownerId !== owner || id !== projectId)
          throw Error("Project access denied");
      },
      async authorizeInstallation() {},
      applicationAvailable: () => true,
    },
  );
  const app = Fastify({ logger: false });
  registerByobRoutes(app, {
    service,
    origin,
    fixture: origin.startsWith("http:"),
    authorize(req, mutation) {
      if (req.headers.cookie !== "fixture=owner")
        throw Object.assign(Error("Sign in"), { statusCode: 401 });
      if (mutation && req.headers["x-csrf-token"] !== csrf)
        throw Object.assign(Error("Invalid CSRF"), { statusCode: 403 });
      return { owner, csrf };
    },
  });
  const root = `/api/bots/${projectId}/byob`,
    headers = { origin, cookie: "fixture=owner", "x-csrf-token": csrf };
  return {
    app,
    db,
    service,
    root,
    headers,
    setError: () => (error = true),
    verified: () => verified,
    async close() {
      await app.close();
      backend.close();
      db.close();
    },
  };
}
test("private routes enforce session/Origin/CSRF, bound input, explicit consent and safe responses", async () => {
  const f = fixture();
  try {
    const input = { applicationId: appId, token, consent: true };
    const unauthorized = await f.app.inject({
      method: "POST",
      url: f.root,
      payload: input,
      headers: { origin: f.headers.origin },
    });
    assert.equal(unauthorized.statusCode, 401);
    const csrfFailure = await f.app.inject({
      method: "POST",
      url: f.root,
      payload: input,
      headers: { ...f.headers, "x-csrf-token": "wrong" },
    });
    assert.equal(csrfFailure.statusCode, 403);
    const originFailure = await f.app.inject({
      method: "POST",
      url: f.root,
      payload: input,
      headers: { ...f.headers, origin: "https://attacker.invalid" },
    });
    assert.equal(originFailure.statusCode, 403);
    const accountHint = await f.app.inject({
      method: "POST",
      url: f.root,
      payload: { ...input, ownerId: owner },
      headers: f.headers,
    });
    assert.equal(accountHint.statusCode, 400);
    const noConsent = await f.app.inject({
      method: "POST",
      url: f.root,
      payload: { ...input, consent: false },
      headers: f.headers,
    });
    assert.equal(noConsent.statusCode, 400);
    assert.equal(f.verified(), 0);
    const oversized = await f.app.inject({
      method: "POST",
      url: f.root,
      payload: { ...input, token: "x".repeat(10000) },
      headers: f.headers,
    });
    assert.equal(oversized.statusCode, 400);
    assert(!oversized.body.includes(token));
    const result = await f.app.inject({
      method: "POST",
      url: f.root,
      payload: input,
      headers: f.headers,
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().status, "ready");
    assert(!result.body.includes(token));
    assert(!result.body.includes("secretRef"));
    assert.equal(result.headers["cache-control"], "no-store, max-age=0");
    const list = await f.app.inject({ url: f.root, headers: f.headers });
    assert.equal(list.statusCode, 200);
    assert(!list.body.includes("secretRef"));
    f.setError();
    const failure = await f.app.inject({
      method: "POST",
      url: f.root + "/" + result.json().identityId + "/rotate",
      payload: { token, consent: true },
      headers: f.headers,
    });
    assert.equal(failure.statusCode, 400);
    assert(!failure.body.includes(token));
    assert(!failure.body.includes("Provider diagnostic"));
  } finally {
    await f.close();
  }
});
test("isolated credential document is noncached, blocks external scripts/network and emits no credential to parent", async () => {
  const f = fixture();
  try {
    const page = await f.app.inject({
      url: f.root + "/private-entry",
      headers: f.headers,
    });
    assert.equal(page.statusCode, 200);
    assert(
      page.headers["content-security-policy"]?.includes("default-src 'none'"),
    );
    assert(
      page.headers["content-security-policy"]?.includes("connect-src 'self'"),
    );
    assert.equal(page.headers["referrer-policy"], "no-referrer");
    assert(page.body.includes('type="password"'));
    assert(page.body.includes("data-no-session-replay"));
    assert(!page.body.includes(token));
    assert(!page.body.includes("localStorage"));
    assert(!page.body.includes("sessionStorage"));
    assert(page.body.includes("{type:'camel-byob-updated'}"));
    const crossSite = await f.app.inject({
      url: f.root + "/private-entry",
      headers: { ...f.headers, "sec-fetch-site": "cross-site" },
    });
    assert.equal(crossSite.statusCode, 403);
    assert.throws(
      () =>
        registerByobRoutes(Fastify(), {
          service: f.service,
          origin: "http://public.example.com",
          authorize: () => ({ owner, csrf }),
        }),
      /HTTPS/,
    );
  } finally {
    await f.close();
  }
});
test(
  "real browser: private token clears after submit/navigation, never reaches responses, storage or parent messages",
  {
    timeout: 30000,
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const f = fixture("http://127.0.0.1:4310");
    // Select a free test port first; options must have its exact trusted origin.
    await f.app.listen({ host: "127.0.0.1", port: 0 });
    const address = f.app.server.address() as { port: number };
    await f.close();
    const origin = `http://127.0.0.1:${address.port}`,
      actual = fixture(origin);
    actual.app.get("/", async (_req, reply) =>
      reply
        .type("text/html")
        .send(
          `<iframe title="Private Discord credential" src="${actual.root}/private-entry"></iframe><script>window.messages=[];addEventListener('message',e=>window.messages.push(e.data))</script>`,
        ),
    );
    await actual.app.listen({ host: "127.0.0.1", port: address.port });
    const browser = await chromium.launch({
        headless: true,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
      }),
      context = await browser.newContext(),
      page = await context.newPage();
    const urls: string[] = [],
      responses: string[] = [],
      errors: string[] = [];
    try {
      await context.addCookies([
        { name: "fixture", value: "owner", url: origin },
      ]);
      page.on("console", (message) => errors.push(message.text()));
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) =>
        urls.push(request.method() + " " + request.url()),
      );
      await page.goto(origin);
      const frame = page.frameLocator(
        'iframe[title="Private Discord credential"]',
      );
      await frame.getByLabel("Discord application ID").fill(appId);
      await frame.getByLabel("Bot token").fill(token);
      await frame.getByRole("checkbox").check();
      const saved = page.waitForResponse(
        (response) =>
          response.url() === origin + actual.root &&
          response.request().method() === "POST",
        { timeout: 5000 },
      );
      const [saveResponse] = await Promise.all([
        saved,
        frame
          .getByRole("button", { name: "Save private credential" })
          .click({ timeout: 5000, noWaitAfter: true }),
      ]).catch(() => {
        throw Error(
          "No intake response: " +
            urls.join("; ") +
            "; " +
            errors.join("; ").replaceAll(token, "[redacted]"),
        );
      });
      assert.equal(saveResponse.status(), 200);
      responses.push(await saveResponse.text());
      await frame
        .getByRole("status")
        .filter({ hasText: "Identity verified" })
        .waitFor();
      assert.equal(await frame.getByLabel("Bot token").inputValue(), "");
      const exported = await page.evaluate(() =>
        JSON.stringify({
          messages: (window as any).messages,
          local: localStorage,
          session: sessionStorage,
        }),
      );
      assert(!exported.includes(token));
      assert(exported.includes("camel-byob-updated"));
      assert(responses.length);
      assert(!responses.join("").includes(token));
      assert(!errors.join("").includes(token));
      await frame.getByLabel("Bot token").fill(token);
      await page.reload();
      assert.equal(
        await page
          .frameLocator('iframe[title="Private Discord credential"]')
          .getByLabel("Bot token")
          .inputValue(),
        "",
      );
    } finally {
      await browser.close();
      await actual.close();
    }
  },
);
