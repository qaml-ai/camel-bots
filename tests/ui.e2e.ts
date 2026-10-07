import "./conversation-ui.e2e.ts";
import "./playground-ui.e2e.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createApp } from "../server/app.ts";
import { approval } from "./helpers/launch.ts";
import { Store } from "../server/store.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { discordProvider, discordOwner } from "../server/auth-discord.ts";
import { discordEnrollmentProvider } from "../server/discord-enrollment.ts";
test(
  "real browser: confirmed deletion removes an active bot, blocks an in-flight build, and cannot return on reload/back",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delete-ui-"));
    const instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
    });
    await instance.app.listen({ host: "127.0.0.1", port: 0 });
    const address = instance.app.server.address() as { port: number };
    const origin = `http://127.0.0.1:${address.port}`;
    // Match the dynamic fixture port before any request; production origin checks
    // remain unchanged. Recreate using the selected port.
    await instance.app.close();
    const app = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
      publicOrigin: origin,
    });
    await app.app.listen({ host: "127.0.0.1", port: address.port });
    const browser = await chromium.launch({
        headless: true,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
      }),
      page = await browser.newPage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const entered = new Promise<void>((r) => (started = r));
    try {
      await page.goto(origin);
      await page.getByRole("button", { name: "Open workspace" }).click();
      await page.getByLabel("Bot name").fill("Keep my data");
      await page.getByLabel("Describe your bot").fill("draft only");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText("Draft saved. Your changes are unpublished."),
      ).toBeVisible();
      const bot = app.store.list("local-owner")[0];
      bot.deployment = {
        version: bot.id,
        machineId: "simulation",
        volumeId: "simulation",
        app: "fixture",
        mode: "mock",
        state: "started",
      };
      app.store.save(bot);
      await page.reload();
      await page.locator("nav button").filter({ hasText: bot.name }).click();
      await page.route(`**/api/bots/${bot.id}/chat`, async (route) => {
        started();
        await gate;
        const response = await route.fetch();
        await route.fulfill({ response });
      });
      await page.getByLabel("Describe your bot").fill("mention counter");
      await page
        .getByRole("button", { name: "Send message", exact: true })
        .click();
      await entered;
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page
        .getByRole("button", { name: "Delete bot", exact: true })
        .click();
      await expect(page.getByRole("dialog")).toContainText(
        "backups are retained",
      );
      await expect(
        page.getByRole("button", { name: "Confirm deletion" }),
      ).toBeDisabled();
      await page.getByRole("button", { name: "Cancel deletion" }).click();
      assert.equal(app.store.list("local-owner").length, 1);
      await page
        .getByRole("button", { name: "Delete bot", exact: true })
        .click();
      await page.getByLabel("Bot name confirmation").fill(bot.name);
      await page.getByRole("button", { name: "Confirm deletion" }).click();
      await expect(
        page.getByText("Bot removed and disconnected.", { exact: false }),
      ).toBeVisible();
      release();
      await expect(
        page.locator("nav button").filter({ hasText: bot.name }),
      ).toHaveCount(0);
      assert.equal(app.store.deletion(bot.id, bot.owner)?.status, "archived");
      assert.deepEqual(
        app.store.archivedBot(bot.id, bot.owner).files,
        bot.files,
      );
      await page.reload();
      await expect(
        page.locator("nav button").filter({ hasText: bot.name }),
      ).toHaveCount(0);
      await page.evaluate((id) => {
        history.pushState(null, "", "/?connected=" + id);
        dispatchEvent(new PopStateEvent("popstate"));
        history.back();
      }, bot.id);
      await expect(
        page.locator("nav button").filter({ hasText: bot.name }),
      ).toHaveCount(0);
    } finally {
      release?.();
      await browser.close();
      await app.app.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
test(
  "real headless browser: opt-in source workspace, versioned save, native workerd rehearsal, immutable simulated publish/stop/redeploy/reload",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const portProbe = createServer();
    await new Promise<void>((r) => portProbe.listen(0, "127.0.0.1", r));
    const port = (portProbe.address() as { port: number }).port;
    await new Promise<void>((r) => portProbe.close(() => r()));
    const origin = `http://127.0.0.1:${port}`,
      root = mkdtempSync(join(tmpdir(), "source-ui-"));
    const instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
      publicOrigin: origin,
    });
    await instance.app.listen({ host: "127.0.0.1", port });
    const browser = await chromium.launch({ headless: true }),
      page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }),
      errors: string[] = [];
    let codingRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/chat")) codingRequests++;
    });
    page.on("pageerror", (e) => errors.push(e.message));
    try {
      await page.goto(origin);
      await page.getByRole("button", { name: "Open workspace" }).click();
      await page.getByLabel("Bot name").fill("Synthetic UI");
      await page.getByLabel("Describe your bot").fill("draft only");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText("Draft saved. Your changes are unpublished."),
      ).toBeVisible();
      await expect(page.getByText("Fixture builder")).toBeVisible();
      await expect(page.getByText("simulated hosting")).toBeVisible();
      codingRequests = 0;
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.getByRole("button", { name: "Source", exact: true }).click();
      await page.getByRole("button", { name: "Use source workspace" }).click();
      await expect(
        page.getByText("4 files in the last immutable package"),
      ).toBeVisible();
      const text = page.getByLabel("Source code");
      const original = await text.inputValue();
      await text.fill(
        original.replace("Hey {author}!", "Browser hi {author}!"),
      );
      await page.getByRole("button", { name: "Save source" }).click();
      await expect(
        page.getByRole("button", { name: "Save source" }),
      ).toBeDisabled();
      await page.getByRole("button", { name: "Close details" }).click();
      await page.getByLabel("Describe your bot").fill("deploy");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText(/Run passing tests on the current source/),
      ).toBeVisible();
      assert.equal(instance.store.list("local-owner")[0].versions.length, 0);
      assert.equal(codingRequests, 0);
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page
        .getByRole("button", { name: "Playground", exact: true })
        .click();
      await page.getByRole("button", { name: "Send test message" }).click();
      await expect(
        page.getByText("Browser hi Miguel! You are mention #1.", {
          exact: true,
        }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Run checks" }).click();
      await expect(
        page.getByText("Keeps state across process restarts"),
      ).toBeVisible();
      await expect(page.locator(".checks .fail")).toHaveCount(0);
      await page.getByRole("button", { name: "Close details" }).click();
      await page.getByLabel("Describe your bot").fill("deploy please");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText(
          "Simulated release ready. Nothing was deployed to Discord.",
        ),
      ).toBeVisible();
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.getByRole("button", { name: "Releases", exact: true }).click();
      await expect(page.getByText("Version 1", { exact: true })).toBeVisible();
      await expect(page.locator(".hosting-card strong")).toHaveText(
        "Simulated",
      );
      assert.equal(
        codingRequests,
        0,
        "deploy uses Publish rather than a paid coding request",
      );
      await page.getByRole("button", { name: "Close details" }).click();
      await page
        .getByLabel("Describe your bot")
        .fill(
          'Make the reply "Agent built {author}! Hello #{count}." and put it live',
        );
      await page
        .getByRole("button", { name: "Send message", exact: true })
        .click();
      await expect(
        page.getByText(
          "Simulated release ready. Nothing was deployed to Discord.",
        ),
      ).toBeVisible();
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.getByRole("button", { name: "Releases", exact: true }).click();
      await expect(page.getByText("Version 2", { exact: true })).toBeVisible();
      await expect(page.locator(".hosting-card strong")).toHaveText(
        "Simulated",
      );
      assert.equal(
        codingRequests,
        1,
        "ordinary request runs the builder with project-scoped publish consent",
      );
      const bot = instance.store.list("local-owner")[0],
        release = bot.versions[0].sourceRelease!;
      assert(release?.packageHash);
      assert.equal(
        bot.versions[0].tests!.sourceRelease!.packageHash,
        release.packageHash,
      );
      await page.getByRole("button", { name: "Stop bot" }).click();
      await expect(page.locator(".hosting-card strong")).toHaveText("Stopped");
      await page
        .getByRole("button", { name: "Redeploy", exact: true })
        .first()
        .click();
      await page.getByRole("button", { name: "Keep data & redeploy" }).click();
      await expect(page.locator(".hosting-card strong")).toHaveText(
        "Simulated",
      );
      await page.reload();
      await page
        .locator("nav button")
        .filter({ hasText: "Synthetic UI" })
        .click();
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.getByRole("button", { name: "Source", exact: true }).click();
      assert.match(
        await page.getByLabel("Source code").inputValue(),
        /Agent built/,
      );
      assert.equal(
        instance.store.list("local-owner")[0].versions[0].sourceRelease!
          .packageHash,
        release.packageHash,
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await instance.app.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
test(
  "real headless browser: public Discord sign-in/create/channel enrollment uses actual web APIs and synthetic provider/Gateway transports without external calls",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "enrollment-ui-")),
      a = approval(),
      scratch = new Store(join(root, "scratch.sqlite")),
      local = new LocalSourceRuntime(scratch),
      runtime = {
        kind: "camelrun" as const,
        me: () => local.me(),
        createVolume: () => local.createVolume(),
        volume: (id: string) => local.volume(id),
      };
    const user = "1550000000000000001",
      guild = "1550000000000000100",
      channel = "1550000000000000200";
    const request: typeof fetch = async (input, options) => {
      const url = String(input);
      if (url === "https://discord.com/api/oauth2/token")
        return Response.json({
          access_token: "synthetic-ui-access",
          token_type: "Bearer",
          scope: String(
            new URLSearchParams(String(options?.body)).get("code"),
          ).includes("enrollment")
            ? "identify guilds"
            : "identify",
          expires_in: 3600,
        });
      if (url === "https://discord.com/api/v10/users/@me")
        return Response.json({ id: user });
      assert.equal(
        url,
        "https://discord.com/api/v10/users/@me/guilds?limit=200",
      );
      return Response.json([{ id: guild, owner: true, permissions: "0" }]);
    };
    const config = {
      origin: a.host.publicOrigin,
      clientId: a.gatewayApplicationId,
      clientSecret: "synthetic-ui-oauth-secret",
    };
    let allowance: any = null;
    const instance = await createApp({
      launchApproval: a,
      publicAccess: true,
      publicOrigin: a.host.publicOrigin,
      dataPath: join(root, "control.sqlite"),
      sourceRuntime: runtime,
      sourceObjects: new LocalObjectStore(join(root, "objects")),
      identityProvider: discordProvider(config, request),
      enrollmentProvider: discordEnrollmentProvider(config, request),
      hosting: {
        mode: "live",
        enroll: async (bot, proof) =>
          (allowance = {
            owner: bot.owner,
            bot: bot.id,
            guildId: proof.guildId,
            channelIds: [proof.channelId],
            expiresAt: a.host.expiresAt,
          }),
        enrollment: async () => allowance,
        deploy: async () => {
          throw Error("No deployment requested");
        },
        stop: async () => {
          throw Error("No stop requested");
        },
        status: async () => null,
        logs: async () => [],
      },
    });
    const address = await instance.app.listen({ host: "127.0.0.1", port: 0 }),
      browser = await chromium.launch({
        headless: true,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
      }),
      context = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
        serviceWorkers: "block",
      }),
      page = await context.newPage(),
      errors: string[] = [],
      transportTrace: {
        path: string;
        status: number;
        cookieNames: string[];
      }[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === a.host.publicOrigin) {
        if (url.pathname.includes("/discord-directory")) {
          await route.fulfill({
            json: url.pathname.endsWith("/channels")
              ? { channels: [{ id: channel, name: "general" }] }
              : {
                  servers: [{ id: guild, name: "Test server" }],
                  authorizationRequired: false,
                  expiresAt: Date.now() + 300000,
                },
          });
          return;
        }
        const response = await route.fetch({
          url: address + url.pathname + url.search,
          headers: await route.request().allHeaders(),
          maxRedirects: 0,
        });
        transportTrace.push({
          path: url.pathname,
          status: response.status(),
          cookieNames: (await context.cookies()).map((c) => c.name),
        });
        if (response.status() === 302) {
          const target = new URL(
            response.headers().location,
            a.host.publicOrigin,
          );
          assert.equal(target.origin, a.host.publicOrigin);
          // Playwright routes do not intercept later hops in an HTTP redirect
          // chain. Test-only navigation document starts a new intercepted
          // request; preserve actual API Set-Cookie headers. External DNS is
          // disabled so a harness regression cannot reach the real hostname.
          await route.fulfill({
            status: 200,
            headers: {
              "content-type": "text/html",
              "set-cookie": response.headers()["set-cookie"] || "",
              "content-security-policy":
                "default-src 'none'; script-src 'unsafe-inline'",
            },
            body:
              "<!doctype html><script>location.replace(" +
              JSON.stringify(target.href) +
              ")</script>",
          });
        } else await route.fulfill({ response });
        return;
      }
      if (
        url.origin === "https://discord.com" &&
        url.pathname === "/oauth2/authorize"
      ) {
        const code = url.searchParams.get("scope")?.includes("guilds")
          ? "synthetic-enrollment"
          : "synthetic-login";
        const target =
          a.host.publicOrigin +
          "/api/auth/callback?code=" +
          code +
          "&state=" +
          url.searchParams.get("state");
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "text/html",
            "content-security-policy":
              "default-src 'none'; script-src 'unsafe-inline'",
          },
          body:
            "<!doctype html><script>location.replace(" +
            JSON.stringify(target) +
            ")</script>",
        });
        return;
      }
      await route.abort();
    });
    try {
      await page.goto(a.host.publicOrigin);
      await page.getByRole("button", { name: "Continue with Discord" }).click();
      await expect(page.getByLabel("Bot name"))
        .toBeVisible({ timeout: 5000 })
        .catch(async (error) => {
          throw Error(
            (error as Error).message +
              "\n" +
              JSON.stringify({
                transportTrace,
                body: (await page.locator("body").innerText()).slice(0, 500),
              }),
          );
        });
      await page.getByLabel("Bot name").fill("Public enrollment UI");
      await page
        .getByLabel("Describe your bot")
        .fill("A friendly mention counter");
      await page.getByRole("button", { name: "Send message" }).click();
      await page
        .getByLabel("Discord server", { exact: true })
        .selectOption(guild);
      await page
        .getByLabel("Discord channel", { exact: true })
        .selectOption(channel);
      let resumed = 0;
      let originalOperation = "";
      await page.route("**/api/bots/*/chat", async (route) => {
        resumed++;
        const intent = route.request().postDataJSON();
        assert.equal(intent.text, "A friendly mention counter");
        assert.equal(intent.allowDeployment, true);
        assert.equal(
          route.request().headers()["idempotency-key"],
          originalOperation,
        );
        assert.equal(
          await page.evaluate(() =>
            sessionStorage.getItem("camel-bots-setup-draft"),
          ),
          null,
        );
        await route.fulfill({
          status: 503,
          json: { error: "Synthetic resume verified; no paid model called" },
        });
      });
      page.on("console", (message) => {
        if (!message.text().startsWith("test-handoff:")) return;
        const capture = JSON.parse(
          message.text().slice("test-handoff:".length),
        );
        originalOperation = capture.operationId;
        assert.equal(capture.owner, discordOwner(user));
      });
      await page.evaluate(() => {
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === "camel-bots-setup-draft") {
            const draft = JSON.parse(value);
            console.log(
              "test-handoff:" +
                JSON.stringify({
                  operationId: draft.operationId,
                  owner: draft.owner,
                }),
            );
          }
          save.call(this, key, value);
        };
      });
      await page
        .getByRole("button", { name: "Connect Discord server" })
        .click();
      await expect(page.getByRole("alert")).toContainText(
        "Synthetic resume verified",
      );
      assert.equal(resumed, 1);
      await page.reload();
      await expect(
        page.getByRole("heading", { name: "Public enrollment UI", level: 2 }),
      ).toBeVisible();
      assert.equal(resumed, 1);
      const bot = instance.store.list(allowance.owner)[0];
      assert.equal(bot.connector.channelId, channel);
      assert.equal(bot.connector.kind, "managed");
      assert(!JSON.stringify(bot).includes("synthetic-ui-access"));
      assert.deepEqual(errors, []);
    } finally {
      await page.unrouteAll({ behavior: "wait" });
      await browser.close();
      await instance.app.close();
      scratch.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "browser WebMCP API fixture: shared server validation, visible UI updates, manual grant lifecycle and logout cleanup",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const portProbe = createServer();
    await new Promise<void>((resolve) =>
      portProbe.listen(0, "127.0.0.1", resolve),
    );
    const port = (portProbe.address() as { port: number }).port;
    await new Promise<void>((resolve) => portProbe.close(() => resolve()));
    const origin = `http://127.0.0.1:${port}`,
      root = mkdtempSync(join(tmpdir(), "builder-tools-browser-"));
    const instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
      publicOrigin: origin,
    });
    await instance.app.listen({ host: "127.0.0.1", port });
    const browser = await chromium.launch({
        headless: true,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
      }),
      page = await browser.newPage();
    // Exercise app registration and HTTP behavior, not claim native engine support.
    await page.addInitScript(`
      const tools=new Map(),saved=new Map();
      const registerTool=async (tool,{signal})=>{tools.set(tool.name,tool);saved.set(tool.name,tool);signal.addEventListener("abort",()=>tools.delete(tool.name),{once:true});};
      const nativeContext=document.modelContext;
      if(nativeContext) Object.defineProperty(nativeContext,"registerTool",{value:registerTool,configurable:true});
      else Object.defineProperty(document,"modelContext",{configurable:true,value:{registerTool}});
      window.builderToolFixture={tools,saved};
    `);
    try {
      await page.goto(origin);
      assert.equal(
        await page.evaluate(
          () => (window as any).builderToolFixture.tools.size,
        ),
        0,
      );
      await page.getByRole("button", { name: "Open workspace" }).click();
      await page.waitForFunction(
        () => (window as any).builderToolFixture.tools.size === 14,
      );
      const created = await page.evaluate(async () => {
        const tool = (window as any).builderToolFixture.tools.get(
          "camel_create_bot",
        );
        return JSON.parse(
          await tool.execute({
            name: "Agent draft",
            operationId: crypto.randomUUID(),
          }),
        );
      });
      const id = created.id;
      assert(id);
      await expect(page.locator("header")).toContainText("Agent draft");
      const foreign = instance.store.create("other-owner", "Never exposed");
      const denied = await page.evaluate(async (projectId) => {
        try {
          await (window as any).builderToolFixture.tools
            .get("camel_get_bot")
            .execute({ projectId });
          return "unexpected";
        } catch (error) {
          return (error as Error).message;
        }
      }, foreign.id);
      assert.match(denied, /not found/i);
      assert.equal(
        await page.evaluate(
          () =>
            (window as any).builderToolFixture.tools.get("camel_publish_bot")
              .annotations.consequentialHint,
        ),
        true,
      );
      await page.locator('summary[aria-label="Workspace options"]').click();
      await page
        .getByRole("button", { name: "Agent access", exact: true })
        .click();
      await expect(
        page.getByRole("dialog", { name: "Agent access" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Create one-hour access" }),
      ).toBeDisabled();
      await page.getByLabel("I authorize this client").check();
      await page
        .getByRole("button", { name: "Create one-hour access" })
        .click();
      const grantRows = instance.store.db
        .prepare("SELECT id,hash FROM builder_mcp_grants")
        .all();
      assert.equal(grantRows.length, 1);
      await expect(
        page.getByRole("button", { name: "Copy access token" }),
      ).toBeVisible();
      const syntheticToken = await page
        .locator('[role="dialog"] input[type="password"]')
        .inputValue();
      const mcpClient = new Client({
        name: "local-browser-fixture",
        version: "1.0.0",
      });
      try {
        await mcpClient.connect(
          new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
            requestInit: {
              headers: { Authorization: "Bearer " + syntheticToken },
            },
          }),
        );
        assert.equal((await mcpClient.listTools()).tools.length, 4);
        const result = await mcpClient.callTool({
          name: "camel_list_bots",
          arguments: {},
        });
        assert.equal(
          (result.structuredContent as { result: { id: string }[] }).result[0]
            .id,
          id,
        );
      } finally {
        await mcpClient.close();
      }
      await page.getByRole("button", { name: "Revoke My MCP client" }).click();
      assert.equal(
        instance.store.db
          .prepare("SELECT count(*) n FROM builder_mcp_grants")
          .get()!.n,
        0,
      );
      await expect(
        page.getByRole("button", { name: "Copy access token" }),
      ).toHaveCount(0);
      await page.getByRole("button", { name: "Close agent access" }).click();
      if (!(await page.getByRole("button", { name: "Sign out" }).isVisible()))
        await page.locator('summary[aria-label="Workspace options"]').click();
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.waitForFunction(
        () => (window as any).builderToolFixture.tools.size === 0,
      );
      const stale = await page.evaluate(async () => {
        try {
          await (window as any).builderToolFixture.saved
            .get("camel_get_bot")
            .execute({ projectId: crypto.randomUUID() });
          return "unexpected";
        } catch (error) {
          return (error as Error).message;
        }
      });
      assert.match(stale, /session changed/);
      // Ordinary browsers receive no injected WebMCP API and remain fully usable.
      const ordinary = await browser.newPage();
      await ordinary.goto(origin);
      await ordinary.getByRole("button", { name: "Open workspace" }).click();
      await ordinary.locator('summary[aria-label="Workspace options"]').click();
      await expect(
        ordinary.getByRole("button", { name: "Agent access", exact: true }),
      ).toBeVisible();
      await ordinary.close();
    } finally {
      await browser.close();
      await instance.app.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "native browser WebMCP discovery and unregister when the installed engine exposes the current document API",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async (t) => {
    const portProbe = createServer();
    await new Promise<void>((resolve) =>
      portProbe.listen(0, "127.0.0.1", resolve),
    );
    const port = (portProbe.address() as { port: number }).port;
    await new Promise<void>((resolve) => portProbe.close(() => resolve()));
    const origin = `http://127.0.0.1:${port}`,
      root = mkdtempSync(join(tmpdir(), "builder-tools-native-"));
    const instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
      publicOrigin: origin,
    });
    await instance.app.listen({ host: "127.0.0.1", port });
    const browser = await chromium.launch({
        headless: true,
        args: [
          "--enable-features=WebMCP,WebMCPTesting",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ],
      }),
      page = await browser.newPage();
    try {
      await page.goto(origin);
      const supported = await page.evaluate(
        () => typeof (document as any).modelContext?.getTools === "function",
      );
      if (!supported) {
        t.skip(
          "Installed Chromium lacks the current native document.modelContext API; API-fixture browser test covers app wiring",
        );
        return;
      }
      await page.getByRole("button", { name: "Open workspace" }).click();
      await page.waitForFunction(
        async () =>
          (await (document as any).modelContext.getTools()).filter(
            (tool: any) => tool.name.startsWith("camel_"),
          ).length === 14,
      );
      await expect
        .poll(async () =>
          page.evaluate(async () => {
            const context = (document as any).modelContext,
              tools = await context.getTools(),
              target = tools.find(
                (tool: any) => tool.name === "camel_list_bots",
              );
            if (!target) return null;
            // Chrome 153 still requires stringified arguments; newer engines accept
            // an object. Registration/execution callbacks use native APIs directly.
            return context.executeTool(target, "{}");
          }),
        )
        .toBe("[]");
      if (!(await page.getByRole("button", { name: "Sign out" }).isVisible()))
        await page.locator('summary[aria-label="Workspace options"]').click();
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.waitForFunction(
        async () =>
          !(await (document as any).modelContext.getTools()).some((tool: any) =>
            tool.name.startsWith("camel_"),
          ),
      );
    } finally {
      await browser.close();
      await instance.app.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
