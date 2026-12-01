import { expect, test, type Page } from "@playwright/test";
import { TEMPLATE_STARTS } from "../../src/shared/template-starts";

// The Quick-Start (pages/discord/create/start-template.tsx, docs/template-starts.md): one screen at /new?start=<id>
// with the bot's name and picture and a box for what to change, which starts with the add-ons the link picked. Create
// copies the template and opens the chat on the new bot; a customization goes to camel-builder as the first message.
const CROSSED = "Cheer every natural 20 and groan at every natural 1 on a d20.";

for (const width of [1440, 390]) test.describe(`template start at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 } });
  const onBot = (page: Page, name: string) => expect(width === 1440
    ? page.getByRole("region", { name: `${name}'s test channel` })
    : page.getByRole("button", { name: `Try ${name} in its test channel` })).toBeVisible();
  test("starts on one screen with the picked add-on in the box, and creating sends it to camel-builder", async ({ page }) => {
    await page.goto("/new?start=template_link&mockTemplate=dnd&add=crits&mock=empty&fast");
    await expect(page.getByRole("heading", { name: TEMPLATE_STARTS.dnd.title })).toBeVisible();
    // Nothing is made until Create: the screen stays, with the name and the add-on the link picked.
    await expect(page).toHaveURL(/\/new\?start=template_link/);
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("dice");
    const customize = page.getByRole("textbox", { name: /Anything to customize/ });
    await expect(customize).toHaveValue(CROSSED);
    // The screen stays inside a phone too; the button is the one way on.
    const create = page.getByRole("button", { name: "Create dice" });
    const bounds = await create.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await create.click();
    await expect(page).toHaveURL(/\/$/);
    await onBot(page, "dice");
    // The add-on goes to camel-builder as the first message, and the lead block that names the saved bot stays out of sight.
    const log = page.getByRole("log", { name: "Messages with camel-builder" });
    await expect(log.getByText(CROSSED)).toBeVisible();
    await expect(log).not.toContainText("<template-start>");
    await expect(page.getByRole("heading", { name: TEMPLATE_STARTS.dnd.title })).toHaveCount(0);
  });
  test("a blank box makes it as it is, and the same link opens on that bot over an account's older bots, again after a reload", async ({ page }) => {
    await page.goto("/new?start=template_link&mockTemplate=dnd&mock=seeded&fast");
    await expect(page.getByRole("heading", { name: TEMPLATE_STARTS.dnd.title })).toBeVisible();
    await expect(page.getByRole("textbox", { name: /Anything to customize/ })).toHaveValue("");
    await page.getByRole("button", { name: "Create & Add to Discord" }).click();
    await expect(page).toHaveURL(/\/$/);
    await onBot(page, "dice");
    await page.reload();
    await onBot(page, "dice");
    // The link again within a day reopens the bot it made, not a second one.
    await page.goto("/new?start=template_link&fast");
    await expect(page).toHaveURL(/\/$/);
    await onBot(page, "dice");
    await expect(page.getByRole("log", { name: "Messages with camel-builder" })).not.toContainText("<template-start>");
  });
});

// Your own app on the Quick-Start, by plan (lib/own-app-room.ts): plans exist in the mock while paid credits are on
// (`mockCredits=0` is Free, `plan` is Plus). `mock=activity` has 1 own-app bot (juniper); `mock=five-apps` has 5.
test.describe("template start's own app by plan", () => {
  const start = (page: Page, query: string) => page.goto(`/new?start=template_link&mockTemplate=dnd&${query}&fast`);
  const own = (page: Page) => page.getByRole("radio", { name: /^Your own app/ });
  const ownCard = (page: Page) => page.locator("label").filter({ has: own(page) });
  const paywall = (page: Page) => page.getByRole("dialog", { name: "Run your own Discord bot" });

  test("Free with room (0 apps): no badge, and choosing it opens the connector", async ({ page }) => {
    await start(page, "mock=empty&mockCredits=0");
    await expect(ownCard(page).locator("[data-slot=plan-badge]")).toHaveCount(0);
    await ownCard(page).getByText("Your own app", { exact: true }).click();
    await expect(own(page)).toBeChecked();
    await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toBeVisible();
    await expect(paywall(page)).toHaveCount(0);
  });

  test("Free at its 1 app: the Plus badge, and choosing it opens the paywall on Plus, never the connector", async ({ page }) => {
    await start(page, "mock=activity&mockCredits=0");
    await expect(ownCard(page).getByText("Plus", { exact: true })).toBeVisible();
    await expect(ownCard(page)).toContainText("Another app comes with camelBot Plus");
    await expect(page.locator("label").filter({ has: page.getByRole("radio", { name: /^Camel's app/ }) })).toContainText("Free and ready now.");
    await ownCard(page).getByText("Your own app", { exact: true }).click();
    await expect(paywall(page)).toBeVisible();
    await expect(paywall(page)).toContainText("You've reached your Free plan limit of 1 custom Discord app.");
    await expect(paywall(page).locator("[data-plan=plus]")).toContainText("Recommended");
    await page.keyboard.press("Escape");
    await expect(own(page)).not.toBeChecked();
    await expect(page.getByRole("radio", { name: /^Camel's app/ })).toBeChecked();
    await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toHaveCount(0);
  });

  test("Plus with room (1/5 apps): no badge, and choosing it opens the connector", async ({ page }) => {
    await start(page, "mock=activity&mockCredits=plan");
    await expect(ownCard(page).locator("[data-slot=plan-badge]")).toHaveCount(0);
    await ownCard(page).getByText("Your own app", { exact: true }).click();
    await expect(own(page)).toBeChecked();
    await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toBeVisible();
    await expect(paywall(page)).toHaveCount(0);
  });

  test("Plus at its 5 apps: the Pro badge, and the paywall recommends Pro", async ({ page }) => {
    await start(page, "mock=five-apps&mockCredits=plan");
    await expect(ownCard(page).getByText("Pro", { exact: true })).toBeVisible();
    await expect(ownCard(page)).toContainText("Another app comes with camelBot Pro");
    await ownCard(page).getByText("Your own app", { exact: true }).click();
    await expect(paywall(page)).toBeVisible();
    await expect(paywall(page).locator("[data-plan=pro]")).toContainText("Recommended");
    await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toHaveCount(0);
  });
});
