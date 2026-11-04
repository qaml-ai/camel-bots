import { expect, test, type Page } from "@playwright/test";

async function createTeam(page: Page, name = "Writers") {
  await page.goto("/teams?mock=seeded&fast");
  await page.getByLabel("Team name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create team", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
}

test("create a team, transfer credits and create a one-use invitation", { tag: "@smoke" }, async ({ page }) => {
  await createTeam(page);
  await expect(page.getByText("Your personal account and builder chat stay yours.")).toHaveCount(0);
  await expect(page.getByText("Members share each bot’s project discussion and draft.", { exact: false })).toBeVisible();
  await page.getByLabel("Credits to transfer", { exact: true }).fill("250");
  await page.getByRole("button", { name: "Transfer to team", exact: true }).click();
  await expect(page.getByRole("list", { name: "Team credit history" })).toContainText("+250");
  await page.getByRole("button", { name: "Create invitation", exact: true }).click();
  const link = page.getByLabel("Invitation link", { exact: true });
  await expect(link).toHaveValue(/\/team-invites\//);
  const address = await link.inputValue();
  await page.goto(address);
  await expect(page.getByRole("heading", { name: "Join Writers", exact: true })).toBeVisible();
  await expect(page.getByText("Accepting does not transfer your personal credits.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Accept invitation", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Writers", level: 1, exact: true })).toBeVisible();
  await page.goto(address);
  await expect(page.getByRole("alert")).toContainText("That isn't here anymore");
});

test("move a personal bot into a team, restrict visibility and inspect who changed it", { tag: "@smoke" }, async ({ page }) => {
  await createTeam(page);
  await page.goto("/bots/bot_mochi?tab=settings&fast");
  await expect(page.getByRole("heading", { name: "Sharing", exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Move ownership", exact: true }).selectOption({ label: "Writers" });
  await page.getByRole("button", { name: "Move bot", exact: true }).click();
  await expect(page.getByText("Owned by", { exact: false }).filter({ has: page.getByRole("link", { name: "Writers", exact: true }) })).toBeVisible();
  await page.getByLabel("Selected members", { exact: true }).check();
  await page.getByRole("button", { name: "Save visibility", exact: true }).click();
  await expect(page.getByText("visibility changed", { exact: false })).toBeVisible();
  await expect(page.getByText("ownership changed", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Switch account: Writers", exact: true }).click();
  await page.getByRole("menuitem", { name: "Personal", exact: true }).click();
  const rail = page.getByRole("navigation", { name: "camel-builder and your bots" });
  await expect(rail.getByRole("link", { name: /mochi/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Switch account: Personal", exact: true }).click();
  await page.getByRole("menuitem", { name: "Writers", exact: true }).click();
  await expect(rail.getByRole("link", { name: /mochi/i })).toBeVisible();
});
