import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.ts";
import { registerChatGptPlugin } from "../server/chatgpt-mcp.ts";
import type { OwnerSession } from "../server/chatgpt-links.ts";

test("real Chromium cross-site linking keeps Strict session off provider/callback, restores CSRF on consent and disconnects locally", async () => {
  const origin = "https://bots.example.test",
    issuer = "https://identity.provider.test";
  const root = mkdtempSync(join(tmpdir(), "chatgpt-consent-browser-")),
    instance = await createApp({
      fixture: true,
      publicOrigin: origin,
      dataPath: join(root, "control.sqlite"),
    });
  const signed: OwnerSession = {
    owner: "local-owner",
    sessionId: "a".repeat(64),
    expires: Date.now() + 600000,
  };
  instance.store.db
    .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
    .run(signed.sessionId, signed.owner, "synthetic-csrf", signed.expires);
  const links = registerChatGptPlugin(instance.app, {
    origin,
    store: instance.store,
    actions: instance.actions,
    clientIds: ["synthetic-chatgpt-client"],
    provider: {
      issuer,
      async begin(c) {
        return issuer + "/authorize?state=" + c.state;
      },
      async finish() {
        return { issuer, subject: "synthetic-browser-subject" };
      },
      async introspect() {
        return { active: false };
      },
    },
    authorize(req, mutation) {
      if (!req.headers.cookie?.includes("session=" + signed.sessionId))
        throw Object.assign(Error("Sign in"), { statusCode: 401 });
      links.assertSession(signed);
      if (mutation && req.headers["x-csrf-token"] !== "synthetic-csrf")
        throw Object.assign(Error("CSRF"), { statusCode: 403 });
      return signed;
    },
  });
  const browser = await chromium.launch({
    headless: true,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  let callbackCookies = "",
    providerCookies = "",
    consentCookies = "",
    consentCsrf = "";
  try {
    const context = await browser.newContext();
    await context.addCookies([
      {
        name: "session",
        value: signed.sessionId,
        url: origin,
        secure: true,
        httpOnly: true,
        sameSite: "Strict",
      },
    ]);
    await context.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url()),
        headers = await req.allHeaders();
      if (url.origin === issuer) {
        providerCookies = headers.cookie ?? "";
        const callback =
          origin +
          "/api/chatgpt/link/callback?code=synthetic&state=" +
          url.searchParams.get("state") +
          "&iss=" +
          encodeURIComponent(issuer);
        return route.fulfill({
          contentType: "text/html",
          body: '<a href="' + callback + '">Return to Camel</a>',
        });
      }
      assert.equal(url.origin, origin);
      headers.host = new URL(origin).host;
      if (url.pathname.endsWith("/callback"))
        callbackCookies = headers.cookie ?? "";
      if (url.pathname.endsWith("/consent")) {
        consentCookies = headers.cookie ?? "";
        consentCsrf = headers["x-csrf-token"];
      }
      const response = await instance.app.inject({
        method: req.method() as "GET" | "POST",
        url: url.pathname + url.search,
        headers,
        ...(req.postData() ? { payload: req.postData()! } : {}),
      });
      const outgoing = Object.fromEntries(
        Object.entries(response.headers)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, Array.isArray(v) ? v.join("\n") : String(v)]),
      );
      await route.fulfill({
        status: response.statusCode,
        headers: outgoing,
        body: response.body,
      });
    });
    const page = await context.newPage();
    await page.goto(origin + "/chatgpt/connect");
    await expect(
      page.getByRole("link", { name: "Open in ChatGPT" }),
    ).toHaveCount(0);
    await page.getByRole("checkbox", { name: /Publish, stop/ }).check();
    await page.getByRole("button", { name: "Choose provider account" }).click();
    await page.getByRole("link", { name: "Return to Camel" }).click();
    await expect(
      page.getByRole("heading", { name: "Confirm account-wide access" }),
    ).toBeVisible();
    assert.equal(providerCookies.includes("session="), false);
    assert.equal(callbackCookies.includes("session="), false);
    assert.equal(callbackCookies.includes("__Host-chatgpt-link="), true);
    await page.getByRole("checkbox", { name: /I permit publication/ }).check();
    await page
      .getByRole("button", { name: "Allow account-wide access" })
      .click();
    await expect(page.getByRole("status")).toContainText("Account linked");
    assert.equal(consentCookies.includes("session=" + signed.sessionId), true);
    assert.equal(consentCsrf, "synthetic-csrf");
    assert.equal(links.list(signed.owner)[0].active, true);
    await page.goto(origin + "/chatgpt/connect");
    await page.getByRole("button", { name: "Disconnect" }).click();
    await expect(page.getByRole("button", { name: "Disconnect" })).toHaveCount(
      0,
    );
    assert.equal(links.list(signed.owner)[0].active, false);
    const text = await page.locator("body").innerText();
    assert.doesNotMatch(
      text,
      /synthetic-browser-subject|synthetic-csrf|access_token|client_secret/,
    );
  } finally {
    await browser.close();
    await instance.app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
