import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Focus rings (docs/discord-ui.md): the keyboard's only, 2px, 2px out from the control, no glow. In Tailwind 4,
 * `outline-none` next to `focus-visible:outline-2` hides the ring, so these check what is drawn, not the classes.
 */

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const avatar = (page: Page) => page.getByRole("button", { name: /your account$/ });
const panel = (page: Page) => page.getByRole("region", { name: "mochi's test channel" });

/** A box-shadow ring: no offset, no blur, a spread, outside (Discord's switch has a resting 1px edge inside it). */
const GLOW = /0px 0px 0px [1-9]\d*px(?! inset)/;

async function expectRing(target: Locator) {
  await expect(target).toBeFocused();
  await expect(target).toHaveCSS("outline-style", "solid");
  await expect(target).toHaveCSS("outline-width", "2px");
  await expect(target).toHaveCSS("outline-offset", "2px");
  // No glow: no shadow spread around it (a resting shadow under it, like a switch's, is fine).
  await expect(target).not.toHaveCSS("box-shadow", GLOW);
}

async function expectNoRing(target: Locator) {
  await expect(target).toBeFocused();
  await expect(target).toHaveCSS("outline-style", "none");
}

/** A colour (a variable's, say) as the browser computes it where `target` is, so in its theme. */
const colorOf = (target: Locator, color: string) =>
  target.evaluate((element: HTMLElement, value) => {
    const probe = document.createElement("i");
    probe.style.color = value;
    element.parentElement!.append(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    return computed;
  }, color);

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

/**
 * A click beside an open menu. Radix starts listening for one in a zero-delay timer once the menu opens (so the click
 * that opened it doesn't close it), and a script's next click can come before that timer: wait for it, as a person would.
 */
async function clickOutside(page: Page) {
  await page.evaluate(() => new Promise((done) => setTimeout(done, 0)));
  await page.mouse.click(700, 500);
}

test("the rail, the account menu and the test channel's buttons ring for the keyboard, not after a click", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();

  await page.keyboard.press("Tab");
  await expectRing(rail(page).getByRole("link", { name: /^camel-builder/ }));
  // The bots' shared free AI (the bolt) sits between camel-builder and the bots.
  await page.keyboard.press("Tab");
  await expectRing(rail(page).getByRole("link", { name: "Your bots' AI" }));
  await page.keyboard.press("Tab");
  await expectRing(rail(page).getByRole("link", { name: /^mochi,/ }));

  // A click on the avatar, and one outside its menu: the menu puts the focus back from code, with no ring.
  await avatar(page).click();
  await clickOutside(page);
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
  await clickOutside(page);
  await expectNoRing(more);

  for (const name of [/^Testing mochi/, /^Simulate$/, /^Talking as/]) {
    const button = panel(page).getByRole("button", { name });
    await tabTo(page, button);
    await expectRing(button);
  }
  // "Only you see this. Its channels and roles come from Dice Goblins. Nothing goes to Discord.": mochi copies the one server it's in.
  const lock = panel(page).getByRole("img", { name: /^Only you see this\./ });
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
  await expect(page.getByRole("heading", { name: "Choose your bot's Discord app" })).toBeFocused();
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

test("buttons and switches (components/ui) ring like the rest, not after a click", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  for (const name of ["Add to Discord", "Build mochi in the chat"]) {
    const button = page.getByRole("button", { name });
    await tabTo(page, button);
    await expectRing(button);
  }

  await page.getByRole("tab", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Pause, download or delete" }).click();
  const pause = page.getByRole("switch", { name: "Pause" });
  await tabTo(page, pause);
  await expectRing(pause);
  // Clicked from nothing focused, as a mouse user would.
  await pause.blur();
  await pause.click();
  await expect(pause).toBeChecked();
  await expectNoRing(pause);
});

test("Get help's select rings for the keyboard, not after picking with the mouse; its text box turns its border blue", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await rail(page).getByRole("button", { name: "Get help" }).click();
  const dialog = page.getByRole("dialog");
  const topic = dialog.getByRole("combobox", { name: "What do you need help with?" });
  await tabTo(page, topic);
  await expectRing(topic);
  // Picked with the keyboard, the list puts the focus back with the ring.
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expectRing(topic);

  // Opened and picked with the mouse: the list puts the focus back from code, with no ring.
  await topic.blur();
  await topic.click();
  await page.getByRole("listbox").getByRole("option").nth(2).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expectNoRing(topic);
  // A key brings it back.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expectRing(topic);

  // A text box: no ring, its border turns blurple, as every field typed into does (the ring's blue is the keyboard's).
  const text = dialog.getByRole("textbox", { name: "What's going on?" });
  const resting = await text.evaluate((element) => getComputedStyle(element).borderTopColor);
  const blue = await colorOf(text, "var(--brand)");
  expect(blue).not.toBe(resting);
  await tabTo(page, text);
  await expect(text).toBeFocused();
  await expect(text).toHaveCSS("border-top-color", blue);
  await expect(text).toHaveCSS("outline-style", "none");
  await expect(text).not.toHaveCSS("box-shadow", GLOW);

  // Sent with nothing in it, it's red, and stays red while it has the focus.
  await dialog.getByRole("button", { name: "Send request" }).click();
  await expect(text).toBeFocused();
  await expect(text).toHaveAttribute("aria-invalid", "true");
  await expect(text).not.toHaveCSS("border-top-color", blue);
  await expect(text).not.toHaveCSS("border-top-color", resting);
});

test("the team dashboard's tab panel and choices ring for the keyboard", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=team");
  const days = page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "7 days" });
  await tabTo(page, days);
  await expectRing(days);
  await tabTo(page, page.getByRole("tabpanel"));
  await expectRing(page.getByRole("tabpanel"));
});

test("Settings' close button and notification switches ring for the keyboard", async ({ page }) => {
  await page.goto("/settings/notifications?mock=seeded&fast");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  const close = settings.getByRole("button", { name: "Close settings" });
  await tabTo(page, close);
  await expectRing(close);
  const notices = settings.getByRole("switch", { name: "Tell me when a bot has a problem" });
  await tabTo(page, notices);
  await expectRing(notices);
  // A mouse click must not leave a keyboard ring after the save.
  await notices.blur();
  await notices.click();
  await expect(notices).not.toBeChecked();
  await expect(notices).toBeEnabled();
  await expect(notices).toHaveCSS("outline-style", "none");
});
