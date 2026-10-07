import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, expect, type Page } from "@playwright/test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createApp } from "../server/app.ts";

const skip =
  process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true";
async function fixture(
  run: (
    page: Page,
    instance: Awaited<ReturnType<typeof createApp>>,
  ) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "conversation-ui-")),
    probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const instance = await createApp({
    fixture: true,
    dataPath: join(root, "control.sqlite"),
    publicOrigin: origin,
  });
  await instance.app.listen({ host: "127.0.0.1", port });
  const browser = await chromium.launch({
    headless: true,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto(origin);
    await page.getByRole("button", { name: "Open workspace" }).click();
    await run(page, instance);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await instance.app.close();
    rmSync(root, { recursive: true, force: true });
  }
}
async function evidence(page: Page, name: string) {
  if (process.env.CAPTURE_UI_EVIDENCE !== "true") return;
  mkdirSync("docs/evidence/chat-first", { recursive: true });
  await page.screenshot({
    path: `docs/evidence/chat-first/${name}.png`,
    fullPage: true,
  });
}

test(
  "conversation UI: empty Send creates, edits, tests and publishes; draft-only keeps source unpublished; mobile and details remain usable",
  { skip },
  async () =>
    fixture(async (page, instance) => {
      await expect(
        page.getByRole("heading", { name: "What should your bot do?" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Send message" }),
      ).toBeDisabled();
      await evidence(page, "empty-desktop");
      const bodies: any[] = [];
      page.on("request", (r) => {
        if (new URL(r.url()).pathname.endsWith("/chat"))
          bodies.push(r.postDataJSON());
      });
      await page.getByLabel("Bot name", { exact: true }).fill("Mochi");
      await page
        .getByLabel("Describe your bot")
        .fill(
          'Make a friendly mention counter with the reply "Hi {author}! Hello #{count}."',
        );
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText(
          "Simulated release ready. Nothing was deployed to Discord.",
        ),
      ).toBeVisible();
      const bot = instance.store.list("local-owner")[0];
      assert.equal(bot.versions.length, 1);
      assert.equal(bot.test?.passed, true);
      assert.equal(bot.deployment?.state, "started");
      assert.equal(bodies[0].allowDeployment, true);
      await expect(
        page.getByRole("button", { name: "Build & deploy" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Source", exact: true }),
      ).toHaveCount(0);
      await expect(page.getByText("Live", { exact: true })).toHaveCount(0);
      await evidence(page, "conversation-desktop");
      await page
        .getByLabel("Describe your bot")
        .fill('Change the reply to "Draft hi {author}!"; do not deploy');
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText("Draft saved. Your changes are unpublished."),
      ).toBeVisible();
      assert.equal(bodies[1].allowDeployment, undefined);
      assert.equal(instance.store.get(bot.id, bot.owner).versions.length, 1);
      await page.setViewportSize({ width: 390, height: 844 });
      assert(
        await page.getByRole("button", { name: "Send message" }).isVisible(),
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      await evidence(page, "conversation-mobile");
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Reset test data", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Source", exact: true }).click();
      await expect(page.getByLabel("Source code")).toBeVisible();
      await page.getByRole("button", { name: "Releases", exact: true }).click();
      await expect(page.getByText("Version 1", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Close details" }).click();
      await page.reload();
      await expect(
        page.getByRole("heading", { name: "Mochi", exact: false }),
      ).toBeVisible();
      await expect(page.getByLabel("Describe your bot")).toHaveValue("");
    }),
);

test(
  "conversation UI: failed Send is retryable with the same operation identity and no false Live claim",
  { skip },
  async () =>
    fixture(async (page, instance) => {
      const bot = instance.store.create("local-owner", "Retry bot");
      await page.reload();
      await page.locator("nav button").filter({ hasText: bot.name }).click();
      const keys: string[] = [];
      let calls = 0;
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      await page.route(`**/api/bots/${bot.id}/chat`, async (route) => {
        keys.push(route.request().headers()["idempotency-key"]);
        if (++calls === 1) {
          await gate;
          await route.fulfill({
            status: 503,
            json: { error: "Builder temporarily unavailable. Retry shortly." },
          });
        } else {
          const response = await route.fetch();
          await route.fulfill({ response });
        }
      });
      await page
        .getByLabel("Describe your bot")
        .fill("Make a friendly mention counter");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText(
          "The agent is editing, testing, and publishing your change…",
        ),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Send message" }),
      ).toBeDisabled();
      await evidence(page, "progress-desktop");
      release();
      await expect(page.getByRole("alert")).toContainText(
        "Builder temporarily unavailable",
      );
      await expect(page.getByLabel("Describe your bot")).toHaveValue(
        "Make a friendly mention counter",
      );
      await evidence(page, "failure-desktop");
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(
        page.getByText(
          "Simulated release ready. Nothing was deployed to Discord.",
        ),
      ).toBeVisible();
      assert.equal(calls, 2);
      assert.equal(keys[0], keys[1]);
      assert.equal(instance.store.get(bot.id, bot.owner).versions.length, 1);
    }),
);

test(
  "conversation UI: navigation fences in-flight responses and interrupt reaches server cancellation without promising rollback",
  { skip },
  async () =>
    fixture(async (page, instance) => {
      const first = instance.store.create("local-owner", "First bot"),
        second = instance.store.create("local-owner", "Second bot");
      await page.reload();
      await page.locator("nav button").filter({ hasText: first.name }).click();
      const cancellation = new AbortController();
      (
        Reflect.get(instance.service.builder, "cancellations") as Map<
          string,
          AbortController
        >
      ).set(first.id, cancellation);
      let response!: () => void;
      const gate = new Promise<void>((r) => {
        response = r;
      });
      await page.route(`**/api/bots/${first.id}/chat`, async (route) => {
        await gate;
        await route.fulfill({
          status: 400,
          json: { error: "Agent interrupted" },
        });
      });
      await page
        .getByLabel("Describe your bot")
        .fill("Make a friendly mention counter");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByRole("button", { name: "Stop agent" }),
      ).toBeVisible();
      await page.locator("nav button").filter({ hasText: second.name }).click();
      await page
        .getByLabel("Describe your bot")
        .fill("Second draft stays here");
      await expect(
        page.getByRole("button", { name: "Stop agent" }),
      ).toHaveCount(0);
      await page.goBack();
      await expect(
        page.getByRole("heading", { name: first.name, exact: false }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Stop agent" }).click();
      await expect(
        page.getByText(
          "Stop requested; work already sent may finish. Waiting for the agent…",
        ),
      ).toBeVisible();
      assert.equal(cancellation.signal.aborted, true);
      await page.locator("nav button").filter({ hasText: second.name }).click();
      response();
      await expect(
        page.getByRole("button", { name: "Send message" }),
      ).toBeEnabled();
      await expect(
        page.getByRole("heading", { name: second.name, exact: false }),
      ).toBeVisible();
      await expect(page.getByLabel("Describe your bot")).toHaveValue(
        "Second draft stays here",
      );
      await page.locator("nav button").filter({ hasText: first.name }).click();
      await expect(page.getByRole("alert")).toContainText(
        "Check saved changes and deployment status",
      );
      await expect(
        page.getByRole("button", { name: "Retry", exact: true }),
      ).toHaveCount(0);
    }),
);

test(
  "conversation UI: setup preserves the first idea and prevents a paid run",
  { skip },
  async () =>
    fixture(async (page, instance) => {
      let chatRequests = 0;
      page.on("request", (r) => {
        if (new URL(r.url()).pathname.endsWith("/chat")) chatRequests++;
      });
      await page.route("**/api/session", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), enrollment: true },
        });
      });
      await page.reload();
      await page
        .getByLabel("Describe your bot")
        .fill("A friendly mention counter");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText(
          "Connect Discord once, then send your idea. No model run has started.",
        ),
      ).toBeVisible();
      await expect(page.getByLabel("Describe your bot")).toHaveValue(
        "A friendly mention counter",
      );
      await expect(
        page.getByRole("heading", { name: "Connect Mochi to Discord" }),
      ).toBeVisible();
      assert.equal(chatRequests, 0);
      assert.equal(instance.store.list("local-owner")[0].versions.length, 0);
      await evidence(page, "contextual-setup");
    }),
);

test(
  "conversation UI: query-only, other-owner and unverified handoffs cannot start a build; draft-only needs no Discord setup",
  { skip },
  async () =>
    fixture(async (page, instance) => {
      const bot = instance.store.create("local-owner", "Guarded handoff");
      const origin = new URL(page.url()).origin;
      const session = await (
        await page.request.get(origin + "/api/session")
      ).json();
      let calls = 0;
      page.on("request", (r) => {
        if (new URL(r.url()).pathname.endsWith("/chat")) calls++;
      });
      await page.goto(origin + "/?connected=" + bot.id);
      await expect(
        page.getByRole("heading", { name: bot.name, exact: false, level: 2 }),
      ).toBeVisible();
      assert.equal(calls, 0);
      const draft = {
        projectId: bot.id,
        owner: "another-owner",
        csrf: session.csrf,
        text: "A counter",
        at: Date.now(),
        operationId: crypto.randomUUID(),
        authorized: true,
        allowDeployment: true,
      };
      await page.evaluate(
        (draft) =>
          sessionStorage.setItem(
            "camel-bots-setup-draft",
            JSON.stringify(draft),
          ),
        draft,
      );
      await page.goto(origin + "/?connected=" + bot.id);
      await expect(page.getByLabel("Describe your bot")).toHaveValue("");
      assert.equal(calls, 0);
      await page.evaluate(
        (draft) =>
          sessionStorage.setItem(
            "camel-bots-setup-draft",
            JSON.stringify(draft),
          ),
        { ...draft, owner: session.owner },
      );
      await page.goto(origin + "/?connected=" + bot.id);
      await expect(page.getByLabel("Describe your bot")).toHaveValue(
        "A counter",
      );
      assert.equal(calls, 0);
      await page.route("**/api/session", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), enrollment: true },
        });
      });
      await page.reload();
      await page
        .getByLabel("Describe your bot")
        .fill("Make a friendly mention counter; draft only");

      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText("Draft saved. Your changes are unpublished."),
      ).toBeVisible();
      assert.equal(calls, 1);
      assert.equal(instance.store.get(bot.id, bot.owner).versions.length, 0);
    }),
);

test(
  "conversation UI: running code stays distinct from pending or uncertain commands, and pending status becomes Live only on matching readiness",
  { skip },
  async () =>
    fixture(async (page, instance) => {
      const bot = instance.store.create("local-owner", "Command status");
      const hash = "a".repeat(64);
      bot.versions = [
        {
          id: "version",
          hash,
          files: bot.files,
          createdAt: new Date().toISOString(),
        },
      ];
      bot.test = { hash, passed: true, cases: [] } as any;
      bot.deployment = {
        version: "version",
        state: "started",
        mode: "live",
        machineId: "synthetic",
        app: "synthetic",
        volumeId: "synthetic",
        commands: {
          state: "pending",
          releaseHash: hash,
          bindings: 1,
          reason: "syncing",
        },
      };
      instance.store.save(bot);
      let statusCalls = 0;
      await page.route(`**/api/bots/${bot.id}/runtime`, async (route) => {
        statusCalls++;
        bot.deployment!.commands!.state = "ready";
        instance.store.save(bot);
        await route.fulfill({ json: { deployment: bot.deployment, logs: [] } });
      });
      await page.reload();
      await page.locator("nav button").filter({ hasText: bot.name }).click();
      await expect(page.locator(".badge")).toHaveText(
        "Code running · commands pending",
      );
      await expect(page.locator(".badge")).toHaveText("Live", {
        timeout: 6000,
      });
      assert.equal(statusCalls, 1);
      bot.deployment!.commands!.state = "uncertain";
      instance.store.save(bot);
      await page.reload();
      await expect(page.locator(".badge")).toHaveText(
        "Code running · commands need review",
      );
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.getByRole("button", { name: "Releases", exact: true }).click();
      await expect(
        page.getByText(
          "Code is running. Discord commands need review. Check status in Details before retrying.",
        ),
      ).toBeVisible();
      await page.getByRole("button", { name: "Close details" }).press("Escape");
      await expect(
        page.getByRole("button", { name: "Details", exact: true }),
      ).toBeFocused();
      assert.equal(
        statusCalls,
        1,
        "uncertain status never automatically retries or polls the command mutation",
      );
    }),
);

test(
  "conversation UI: uncertain first creation retries the committed request once without duplicating the bot or changing consent",
  { skip },
  async () =>
    fixture(async (page, instance) => {
      const keys: string[] = [],
        bodies: unknown[] = [],
        chatBodies: any[] = [];
      await page.route("**/api/bots", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        keys.push(route.request().headers()["idempotency-key"]);
        bodies.push(route.request().postDataJSON());
        const response = await route.fetch();
        if (keys.length === 1) {
          assert.equal(response.status(), 200);
          assert.equal(instance.store.list("local-owner").length, 1);
          await route.abort("failed");
        } else await route.fulfill({ response });
      });
      page.on("request", (r) => {
        if (new URL(r.url()).pathname.endsWith("/chat"))
          chatBodies.push(r.postDataJSON());
      });
      await page.getByLabel("Bot name", { exact: true }).fill("One project");
      await page
        .getByLabel("Describe your bot")
        .fill("Make a friendly mention counter but keep it offline");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByRole("alert")).toBeVisible();
      assert.equal(instance.store.list("local-owner").length, 1);
      assert.equal(chatBodies.length, 0);
      await expect(page.getByLabel("Describe your bot")).toHaveValue(
        "Make a friendly mention counter but keep it offline",
      );
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText("Draft saved. Your changes are unpublished."),
      ).toBeVisible();
      assert.equal(keys.length, 2);
      assert.equal(keys[0], keys[1]);
      assert.deepEqual(bodies[0], bodies[1]);
      assert.equal(instance.store.list("local-owner").length, 1);
      assert.equal(chatBodies.length, 1);
      assert.equal(chatBodies[0].allowDeployment, undefined);
      assert.equal(instance.store.list("local-owner")[0].versions.length, 0);
    }),
);

test(
  "conversation UI: delayed Discord connection cannot redirect or resume stale consent after an edit or project switch",
  { skip },
  async () => {
    for (const change of ["edit", "switch"])
      await fixture(async (page, instance) => {
        const first = instance.store.create("local-owner", "Connect first"),
          second = instance.store.create("local-owner", "Connect second");
        await page.route("**/api/session", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            response,
            json: { ...(await response.json()), enrollment: true },
          });
        });
        await page.route(`**/api/bots/${first.id}/discord-directory`, (route) =>
          route.fulfill({
            json: {
              servers: [{ id: "111111111111111111", name: "Test server" }],
              authorizationRequired: false,
            },
          }),
        );
        await page.route(
          `**/api/bots/${first.id}/discord-directory/*/channels?managed=true`,
          (route) =>
            route.fulfill({
              json: {
                channels: [{ id: "222222222222222222", name: "Test channel" }],
              },
            }),
        );
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let connectionRequests = 0,
          chatRequests = 0;
        page.on("request", (request) => {
          if (new URL(request.url()).pathname.endsWith("/chat")) chatRequests++;
        });
        await page.route(
          `**/api/bots/${first.id}/connect-discord`,
          async (route) => {
            connectionRequests++;
            await gate;
            // If a stale callback is followed, verified enrollment would enable the original paid intent.
            first.connector.secretReady = true;
            instance.store.save(first);
            await route.fulfill({
              json: {
                url: new URL(page.url()).origin + "/?connected=" + first.id,
              },
            });
          },
        );
        await page.reload();
        await page
          .locator("nav button")
          .filter({ hasText: first.name })
          .click();
        await page
          .getByLabel("Describe your bot")
          .fill("Make a friendly mention counter");
        await page.getByRole("button", { name: "Send message" }).click();
        await expect(
          page.getByText(
            "Connect Discord once, then send your idea. No model run has started.",
          ),
        ).toBeVisible();
        await page
          .getByLabel("Discord server", { exact: true })
          .selectOption("111111111111111111");
        await page
          .getByLabel("Discord channel", { exact: true })
          .selectOption("222222222222222222");
        await page
          .getByRole("button", { name: "Connect Discord server" })
          .click();
        await expect.poll(() => connectionRequests).toBe(1);
        if (change === "edit")
          await page
            .getByLabel("Describe your bot")
            .fill("Hold off on deployment");
        else
          await page
            .locator("nav button")
            .filter({ hasText: second.name })
            .click();
        const expectedUrl = page.url();
        release();
        await expect(
          page.getByText("Connecting Discord…", { exact: true }),
        ).toHaveCount(0);
        await page.request.get(new URL(page.url()).origin + "/api/session");
        assert.equal(
          page.url(),
          expectedUrl,
          "stale connection response cannot redirect",
        );
        assert.equal(chatRequests, 0);
        assert.equal(
          await page.evaluate(() =>
            sessionStorage.getItem("camel-bots-setup-draft"),
          ),
          null,
        );
        await expect(page.getByLabel("Describe your bot")).toHaveValue(
          change === "edit" ? "Hold off on deployment" : "",
        );
      });
  },
);
