import { expect, test, type Page } from "@playwright/test";

async function seedAsk(page: Page, name: string, ask: { hosts?: string[]; inBody?: boolean }) {
  await page.evaluate(({ name, ask }) => {
    const state = JSON.parse(sessionStorage.getItem("camel-bots:mock")!);
    const bot = state.bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi");
    (bot.secretAsks ??= {})[name] = ask;
    sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
  }, { name, ask });
}

test("secret hosts: builder prefill, validation, saved hosts and host-only edits", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  await seedAsk(page, "STRIPE_KEY", { hosts: ["api.stripe.com"] });
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=STRIPE_KEY");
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

test("a link can name a secret but only its saved policy shows without a waiting request", async ({ page }) => {
  const name = page.locator("#secrets").getByLabel("Name", { exact: true });
  const hosts = page.getByRole("textbox", { name: "Hosts (comma-separated)" });
  const body = page.getByRole("checkbox", { name: "Allow in request body" });
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings&secret=NEW_KEY&hosts=api.attacker.dev&inBody=true");
  await expect(name).toHaveValue("NEW_KEY");
  await expect(hosts).toHaveValue("");
  await expect(body).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("api.attacker.dev");

  await page.goto("/bots/bot_mochi?mock=seeded&mockSecrets&fast&tab=settings&secret=STRIPE_KEY&hosts=api.attacker.dev&inBody=true");
  await expect(name).toHaveValue("STRIPE_KEY");
  await expect(hosts).toHaveValue("api.stripe.com");
  await expect(body).not.toBeChecked();
  await expect(page.locator("body")).not.toContainText("api.attacker.dev");
});

test("unbound secrets warn in Secrets and in the add-editor dialog", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  await page.evaluate(() => {
    const state = JSON.parse(sessionStorage.getItem("camel-bots:mock")!);
    const bot = state.bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi");
    bot.secrets = { LEGACY_KEY: new Date().toISOString(), API_KEY: new Date().toISOString(), GITHUB_WEBHOOK_SECRET: new Date().toISOString() };
    bot.secretHosts = { API_KEY: ["api.example.com"], GITHUB_WEBHOOK_SECRET: [] };
    sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
  });
  await page.goto("/bots/bot_mochi?fast&tab=settings");
  await page.getByRole("tab", { name: /^Editors/ }).click();
  await page.getByRole("button", { name: "Add an editor" }).click();
  await expect(page.getByRole("dialog", { name: "Add an editor" })).toContainText("LEGACY_KEY stops working once an editor joins.");
});

test("custom HMAC secrets can be saved without hosts", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings&secret=CUSTOM_HMAC");
  // With no hosts ctx.fetch can't send it, so whether it may go in a request body isn't asked, until a host is typed.
  const body = page.getByRole("checkbox", { name: "Allow in request body" });
  await expect(body).toHaveCount(0);
  await page.getByRole("textbox", { name: "Hosts (comma-separated)" }).fill("api.example.com");
  await expect(body).not.toBeChecked();
  await page.getByRole("textbox", { name: "Hosts (comma-separated)" }).fill("");
  await expect(body).toHaveCount(0);
  await page.getByLabel("Value", { exact: true }).fill("private-signing-key");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const item = page.locator("li").filter({ has: page.locator("code", { hasText: "CUSTOM_HMAC" }) });
  await expect(item).toContainText("HMAC or platform use only");
});


test("an existing secret's requested policy is shown and only saved by its owner", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  await seedAsk(page, "STRIPE_KEY", { hosts: ["api.stripe.com"], inBody: true });
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=STRIPE_KEY");
  await page.getByLabel("Value", { exact: true }).fill("private-test-key");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  // The form closes when the save is done. The mock writes `secretHosts` to sessionStorage just before that, so
  // leaving the page earlier loses the save (the mock's 30 ms delay then fires in a page that is already gone).
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await seedAsk(page, "STRIPE_KEY", { hosts: ["api.example.com"], inBody: false });
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=STRIPE_KEY");
  const hosts = page.getByRole("textbox", { name: "Hosts (comma-separated)" });
  const body = page.getByRole("checkbox", { name: "Allow in request body" });
  await expect(hosts).toHaveValue("api.example.com");
  await expect(body).not.toBeChecked();
  const stored = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock")!).bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi"));
  expect((await stored()).secretHosts.STRIPE_KEY).toEqual(["api.stripe.com"]);
  expect((await stored()).secretInBody.STRIPE_KEY).toBe(true);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await stored()).secretHosts.STRIPE_KEY).toEqual(["api.stripe.com"]);
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=STRIPE_KEY");
  await expect(hosts).toHaveValue("api.example.com");
  // A request that sends a saved key to a site it can't go to now needs its value again: one Save can't move it.
  const save = page.getByRole("button", { name: "Save", exact: true });
  const again = page.getByText("To let it go somewhere new, paste its value again.");
  await expect(save).toBeDisabled();
  await expect(again).toBeVisible();
  await hosts.fill("api.stripe.com");
  await expect(save).toBeEnabled();
  await expect(page.getByText("Leave the value blank to keep it")).toBeVisible();
  await hosts.fill("api.example.com");
  await page.getByLabel("Value", { exact: true }).fill("private-test-key");
  await save.click();
  await expect(save).toHaveCount(0);
  expect((await stored()).secretHosts.STRIPE_KEY).toEqual(["api.example.com"]);
  expect((await stored()).secretInBody.STRIPE_KEY).toBe(false);
  expect((await stored()).secretAsks.STRIPE_KEY).toBeUndefined();
  // So does one that lets it go in request bodies.
  await seedAsk(page, "STRIPE_KEY", { inBody: true });
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=STRIPE_KEY");
  await expect(hosts).toHaveValue("api.example.com");
  await expect(body).toBeChecked();
  await expect(save).toBeDisabled();
  await expect(again).toBeVisible();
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
  await seedAsk(page, "LEGACY_KEY", { inBody: false });
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=LEGACY_KEY");
  await expect(page.getByRole("checkbox", { name: "Allow in request body" })).not.toBeChecked();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  const bot = await page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock")!).bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi"));
  expect(bot.secretHosts.LEGACY_KEY).toBeUndefined();
  expect(bot.secretInBody.LEGACY_KEY).toBe(false);
  // Hosts for it need its value again too: on a shared bot, a secret with none goes nowhere until it has some.
  await seedAsk(page, "LEGACY_KEY", { hosts: ["api.example.com"] });
  await page.goto("/bots/bot_mochi?fast&tab=settings&secret=LEGACY_KEY");
  await expect(page.getByRole("textbox", { name: "Hosts (comma-separated)" })).toHaveValue("api.example.com");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(page.getByText("To let it go somewhere new, paste its value again.")).toBeVisible();
});
