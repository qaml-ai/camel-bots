import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Focus rings (docs/discord-ui.md): the keyboard's only, 2px, 2px out from the control, no glow. In Tailwind 4,
 * `outline-none` next to `focus-visible:outline-2` hides the ring, so these check what is drawn, not the classes.
 */

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const avatar = (page: Page) => page.getByRole("button", { name: /your account$/ });
const panel = (page: Page) => page.getByRole("region", { name: "mochi's test channel" });

async function expectRing(target: Locator) {
  await expect(target).toBeFocused();
  await expect(target).toHaveCSS("outline-style", "solid");
  await expect(target).toHaveCSS("outline-width", "2px");
  await expect(target).toHaveCSS("outline-offset", "2px");
  await expect(target).toHaveCSS("box-shadow", "none");
}

async function expectNoRing(target: Locator) {
  await expect(target).toBeFocused();
  await expect(target).toHaveCSS("outline-style", "none");
}

/** Puts the focus on the Tab stop just before `target`, then presses Tab: a real keyboard Tab onto it. */
async function tabTo(page: Page, target: Locator) {
  await target.evaluate((element: HTMLElement) => {
    const stops = [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), textarea, summary, [tabindex]")].filter(
      (stop) => stop.tabIndex >= 0 && stop.getClientRects().length > 0,
    );
    stops[stops.indexOf(element) - 1].focus();
  });
  await page.keyboard.press("Tab");
}

test("the rail, the account menu and the test channel's buttons ring for the keyboard, not after a click", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();

  await page.keyboard.press("Tab");
  await expectRing(rail(page).getByRole("link", { name: /^camel-builder/ }));
  await page.keyboard.press("Tab");
  await expectRing(rail(page).getByRole("link", { name: /^mochi,/ }));

  // A click on the avatar, and one outside its menu: the menu puts the focus back from code, with no ring.
  await avatar(page).click();
  await page.mouse.click(700, 500);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expectNoRing(avatar(page));
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expectRing(avatar(page));

  // The test channel's ⋯: from the keyboard, its ring comes back when Escape closes the menu.
  await page.getByRole("combobox", { name: "Message camel-builder" }).fill("@mochi ");
  const more = panel(page).getByRole("button", { name: /^More for #/ });
  await tabTo(page, more);
  await expectRing(more);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expectRing(more);
  // A click from the message box (a text box counts as keyboard focus), and one outside: no ring.
  await page.getByRole("combobox", { name: "Message camel-builder" }).click();
  await more.click();
  await page.mouse.click(700, 500);
  await expectNoRing(more);

  for (const name of [/^Testing mochi/, /^Schedules and alarms/, /^Talking as/]) {
    const button = panel(page).getByRole("button", { name });
    await tabTo(page, button);
    await expectRing(button);
  }
  const lock = panel(page).getByRole("img", { name: "Only you see this. Nothing goes to Discord." });
  await tabTo(page, lock);
  await expectRing(lock);
  await lock.blur();
  await lock.click();
  await expectNoRing(lock);
});

test("Get help's ×, the create flow's dots and its preview, and the bot page's tabs ring for the keyboard", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await rail(page).getByRole("button", { name: "Get help" }).click();
  const close = page.getByRole("dialog").getByRole("button", { name: "Close" });
  await tabTo(page, close);
  await expectRing(close);
  await page.keyboard.press("Escape");

  await page.goto("/new?mock=seeded&fast");
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Post a trivia question when asked");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Choose how your bot appears in Discord" })).toBeFocused();
  const done = page.getByRole("navigation", { name: "Steps" }).getByRole("button", { name: /go back$/ });
  await tabTo(page, done);
  await expectRing(done);
  // The preview under "What changes" is a Tab stop of its own.
  await tabTo(page, page.getByRole("tabpanel"));
  await expectRing(page.getByRole("tabpanel"));

  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await tabTo(page, page.getByRole("tabpanel"));
  await expectRing(page.getByRole("tabpanel"));
});

test("an app's row in Switch app rings for the keyboard", async ({ page }) => {
  await page.goto("/bots/bot_juniper?mock=problems&fast");
  await page.getByRole("button", { name: "Switch app" }).click();
  const row = page.getByRole("dialog", { name: "Switch juniper's app" }).getByRole("radio", { name: /^Juniper/ });
  await tabTo(page, row);
  await expectRing(row);
});

test("the team dashboard's tab panel and choices ring for the keyboard", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=team");
  const days = page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "7 days" });
  await tabTo(page, days);
  await expectRing(days);
  await tabTo(page, page.getByRole("tabpanel"));
  await expectRing(page.getByRole("tabpanel"));
});
