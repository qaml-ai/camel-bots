import { expect, test } from "@playwright/test";

test("secret hosts: builder prefill, validation, saved hosts and host-only edits", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings&secret=STRIPE_KEY&hosts=api.stripe.com");
  const hosts = page.getByRole("textbox", { name: "Hosts (comma-separated)" });
  await expect(hosts).toHaveValue("api.stripe.com");
  await page.getByLabel("Value", { exact: true }).fill("private-test-key");
  const save = page.getByRole("button", { name: "Save", exact: true });
  for (const invalid of ["*", "com", "*.co.uk", "127.0.0.1", "https://api.stripe.com", "api.stripe.com:443", "api.stripe.com,"]) {
    await hosts.fill(invalid);
    await expect(save).toBeDisabled();
  }
  await page.getByRole("checkbox", { name: "Allow in request body" }).check();
  await hosts.fill("api.stripe.com, *.example.com");
  await expect(save).toBeEnabled();
  await save.click();
  const item = page.locator("li").filter({ has: page.locator("code", { hasText: "STRIPE_KEY" }) });
  await expect(item).toContainText("api.stripe.com, *.example.com");
  await expect(page.getByText("private-test-key", { exact: true })).toHaveCount(0);
  await item.getByRole("button", { name: "Edit STRIPE_KEY" }).click();
  await expect(hosts).toHaveValue("api.stripe.com, *.example.com");
  await expect(page.getByRole("checkbox", { name: "Allow in request body" })).toBeChecked();
  await hosts.fill("api.stripe.com");
  await save.click();
  await expect(item).toContainText("api.stripe.com");
  await expect(item).not.toContainText("*.example.com");
});


test("unbound secrets warn in Secrets and Sharing before sharing is allowed", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  await expect(page.getByRole("button", { name: "Share this bot", exact: true })).toBeEnabled();
  await page.evaluate(() => {
    const state = JSON.parse(sessionStorage.getItem("camel-bots:mock")!);
    const bot = state.bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi");
    bot.secrets = { LEGACY_KEY: new Date().toISOString(), API_KEY: new Date().toISOString(), GITHUB_WEBHOOK_SECRET: new Date().toISOString() };
    bot.secretHosts = { API_KEY: ["api.example.com"], GITHUB_WEBHOOK_SECRET: [] };
    sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
  });
  await page.goto("/bots/bot_mochi?fast&tab=settings");
  const warning = "These secrets have no hosts yet and won't work while the bot is shared: LEGACY_KEY";
  await expect(page.getByText(warning, { exact: true })).toHaveCount(2);
  await expect(page.getByText(/Secrets this bot can use:/)).toContainText("API_KEY (api.example.com)");
  await expect(page.getByText(/Secrets this bot can use:/)).toContainText("GITHUB_WEBHOOK_SECRET (HMAC or platform use only)");
  await page.getByRole("button", { name: "Share this bot", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop sharing", exact: true })).toBeVisible();
  await expect(page.getByText(warning, { exact: true })).toHaveCount(2);
});

test("custom HMAC secrets can be saved without hosts", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings&secret=CUSTOM_HMAC");
  await page.getByLabel("Value", { exact: true }).fill("private-signing-key");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const item = page.locator("li").filter({ has: page.locator("code", { hasText: "CUSTOM_HMAC" }) });
  await expect(item).toContainText("HMAC or platform use only");
});


test("an existing secret's requested policy is shown and only saved by its owner", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings&secret=STRIPE_KEY&hosts=api.stripe.com&inBody=true");
  await page.getByLabel("Value", { exact: true }).fill("private-test-key");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=STRIPE_KEY&hosts=api.example.com&inBody=false");
  const hosts = page.getByRole("textbox", { name: "Hosts (comma-separated)" });
  const body = page.getByRole("checkbox", { name: "Allow in request body" });
  await expect(hosts).toHaveValue("api.example.com");
  await expect(body).not.toBeChecked();
  const stored = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock")!).bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi"));
  expect((await stored()).secretHosts.STRIPE_KEY).toEqual(["api.stripe.com"]);
  expect((await stored()).secretInBody.STRIPE_KEY).toBe(true);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await stored()).secretHosts.STRIPE_KEY).toEqual(["api.stripe.com"]);
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=STRIPE_KEY&hosts=api.example.com&inBody=false");
  await expect(hosts).toHaveValue("api.example.com");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  expect((await stored()).secretHosts.STRIPE_KEY).toEqual(["api.example.com"]);
  expect((await stored()).secretInBody.STRIPE_KEY).toBe(false);
});


test("a body-only request preserves an existing unbound secret's hosts", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  await page.evaluate(() => {
    const state = JSON.parse(sessionStorage.getItem("camel-bots:mock")!);
    const bot = state.bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi");
    bot.secrets = { LEGACY_KEY: new Date().toISOString() };
    bot.secretHosts = {};
    bot.secretInBody = { LEGACY_KEY: true };
    sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
  });
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=LEGACY_KEY&inBody=false");
  await expect(page.getByRole("checkbox", { name: "Allow in request body" })).not.toBeChecked();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  const bot = await page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock")!).bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi"));
  expect(bot.secretHosts.LEGACY_KEY).toBeUndefined();
  expect(bot.secretInBody.LEGACY_KEY).toBe(false);
});
