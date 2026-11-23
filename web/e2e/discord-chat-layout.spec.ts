import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/** A layout message (Discord's Components V2) in the test channel: drawn as Discord draws it, and its components work. */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });

test("a layout shows its container, section, thumbnail, gallery, spoiler and separators, and its button and select answer", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  // camel-builder adds penny's /rules, a layout, and tries it in the test channel.
  await message(page).fill("@penny add the rules");
  await message(page).press("Enter");
  const channel = panel(page, "penny");
  const replies = channel.getByRole("article", { name: "camel" });
  await expect(channel).toContainText("used /penny rules");
  await expect(replies).toHaveCount(1);
  const rules = replies.first();
  const container = rules.locator("[data-layout=container]");
  await expect(container).toBeVisible();
  // The accent bar is the container's color.
  expect(await container.evaluate((element) => getComputedStyle(element).borderLeftColor)).toBe("rgb(87, 242, 135)");
  await expect(container.getByText("House rules")).toBeVisible();
  await expect(container.getByText("2. No spam")).toBeVisible();
  await expect(container.locator("[data-layout=section] img")).toHaveAttribute("alt", "Rules");
  await expect(container.locator("[data-layout=gallery] img")).toHaveCount(2);
  await expect(container.locator("hr")).toHaveCount(1);
  await expect(rules.getByText("Questions? Ask a moderator.")).toHaveClass(/text-xs/);
  // A spoiler stays blurred until clicked.
  const spoiler = container.getByRole("button", { name: "Spoiler: show it" });
  await expect(spoiler).toBeVisible();
  await spoiler.click();
  await expect(spoiler).toHaveCount(0);
  await expect(container.getByRole("img", { name: "Book club" })).toBeVisible();

  // A button in the container runs the bot's interaction, and its answer is a layout too.
  await container.getByRole("button", { name: "I agree" }).click();
  await expect(replies).toHaveCount(2);
  await expect(channel).toContainText("clicked “I agree”");
  await expect(replies.last()).toContainText("Thanks for agreeing to the rules!");
  await expect(replies.last()).toContainText("Only you can see this");

  // So does its select, with the values picked. Then it shows its placeholder again, as Discord's does once the bot
  // has answered, so the same pick can be tried again.
  const select = container.getByRole("combobox");
  await select.click();
  await page.getByRole("option", { name: "Reader" }).click();
  await expect(replies).toHaveCount(3);
  await expect(replies.last()).toContainText("You picked reader.");
  await expect(select).toHaveText("Pick your roles");
  await select.click();
  await page.getByRole("option", { name: "Reader" }).click();
  await expect(replies).toHaveCount(4);
});

test("a select of several sends once it has its fewest, says how many it needs when closed short, and starts over once sent", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  // The rules' select takes 2 to 3 of three roles here.
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    const several = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(several);
      if (!value || typeof value !== "object") return value;
      const out = Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, several(inner)]));
      return out.customId === "rules:role" ? { ...out, min: 2, max: 3, options: [{ label: "Gamer", value: "gamer" }, { label: "Reader", value: "reader" }, { label: "Artist", value: "artist" }] } : out;
    };
    for (const name of ["preview", "previewRuns"] as const) {
      const real = (api[name] as (...args: unknown[]) => Promise<unknown>).bind(api);
      Object.assign(api, { [name]: async (...args: unknown[]) => several(await real(...args)) });
    }
  });
  await message(page).fill("@penny add the rules");
  await message(page).press("Enter");
  const replies = panel(page, "penny").getByRole("article", { name: "camel" });
  await expect(replies).toHaveCount(1);
  const select = replies.first().getByRole("combobox").filter({ hasText: "Pick your roles" });

  // One ticked and closed: nothing is sent, the tick goes, and a line under it says how many it needs.
  await select.click();
  await page.getByRole("option", { name: "Gamer" }).click();
  await page.keyboard.press("Escape");
  await expect(select).toHaveAccessibleDescription("Pick at least 2.");
  await expect(select).toHaveAttribute("aria-invalid", "true");
  await expect(select).toHaveText("Pick your roles");
  await expect(replies).toHaveCount(1);
  // The page's next stop after the field, where a Tab from it goes (marked while the field still shows its placeholder).
  const after = await select.evaluate(field => {
    // What a Tab from the closed field reaches: the page's next stop (not the open list's, nor Radix's focus guards).
    const all = [...document.querySelectorAll<HTMLElement>("button, input, textarea, select, a[href], [tabindex]")].filter(element => element.tabIndex >= 0
      && !element.matches(":disabled, [data-radix-focus-guard]") && !element.closest("[data-radix-popper-content-wrapper]") && element.checkVisibility());
    const next = all.find(element => field.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING && !field.contains(element));
    next?.setAttribute("data-next", "");
    return !!next;
  });
  expect(after).toBe(true);
  // Opened again, the line goes.
  await select.click();
  await expect(page.getByText("Pick at least 2.")).toHaveCount(0);
  await page.getByRole("option", { name: "Gamer" }).click();
  await page.getByRole("option", { name: "Artist" }).click();
  // Tab closes it too, and goes on to what comes after the field, as it would from the closed field.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.locator("[data-next]")).toBeFocused();
  await expect(replies).toHaveCount(2);
  await expect(replies.last()).toContainText("You picked gamer, artist.");
  // Sent, it's back to its placeholder, so the same picks can be sent again.
  await expect(select).toHaveText("Pick your roles");
  await expect(select).not.toHaveAttribute("aria-invalid", "true");
});

test("a button opens the manifest's form, filled in as Discord shows it; a role select offers the test server's roles", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await message(page).fill("@penny add the rules");
  await message(page).press("Enter");
  const channel = panel(page, "penny");
  const replies = channel.getByRole("article", { name: "camel" });
  await expect(replies).toHaveCount(1);
  // camel-builder tries /rules before it saves it, and the form is the saved code's: it's there once the save is done.
  await expect(page.getByText(/has \/rules now/)).toBeVisible();

  // The form opens from the button, without running the bot, and says what opens it.
  await replies.first().getByRole("button", { name: "Apply to be a mod" }).click();
  const form = page.getByRole("dialog", { name: "Become a moderator" });
  await expect(form).toBeVisible();
  await expect(form).toHaveAccessibleDescription("“Apply to be a mod” opens this form in Discord.");
  await expect(form.getByText("Tell us a little about you.")).toBeVisible();
  // As in Discord, Submit is always on: pressed with something missing, each missing field says so under its label,
  // and the first takes the focus. The form stays open (nothing is sent).
  const submit = form.getByRole("button", { name: "Submit" });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(form.getByText("This field is required")).toHaveCount(2);
  const why = form.getByLabel("Why do you want to help?");
  await expect(why).toBeFocused();
  await expect(why).toHaveAttribute("aria-invalid", "true");
  await expect(why).toHaveAccessibleDescription("This field is required");
  await expect(form.getByRole("radiogroup", { name: "When are you around?" })).toHaveAccessibleDescription("This field is required");
  await expect(form).toBeVisible();
  // Each line goes as its field is filled in.
  await why.fill("I like helping");
  await expect(form.getByText("This field is required")).toHaveCount(1);
  await form.getByRole("radio", { name: "Evenings" }).check();
  await expect(form.getByText("This field is required")).toHaveCount(0);
  await form.getByRole("checkbox", { name: "I've read the rules" }).check();
  await form.getByRole("combobox").click();
  await page.getByRole("option", { name: "Sam" }).click();
  await submit.click();
  await expect(form).toHaveCount(0);
  await expect(replies).toHaveCount(2, { timeout: 10_000 });
  await expect(channel).toContainText("filled in “Apply to be a mod”'s form");
  await expect(replies.last()).toContainText("Thanks for applying");
  await expect(replies.last()).toContainText("I like helping · pm · sam · rules");

  // A role select lists the test server's roles.
  await replies.first().getByRole("combobox").filter({ hasText: "Pick a role" }).click();
  await page.getByRole("option", { name: "@Moderator" }).click();
  await expect(replies.last()).toContainText("You picked moderator.");
});

test("a button clicked before the page has the saved manifest opens its form once the manifest comes", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  // Every manifest check waits for the test: the page keeps penny's from before /rules until it lets them go.
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    const check = api.check.bind(api);
    const held = new Promise<void>((resolve) => Object.assign(window, { letChecksGo: resolve }));
    api.check = async (id) => {
      await held;
      return check(id);
    };
  });
  await message(page).fill("@penny add the rules");
  await message(page).press("Enter");
  await expect(page.getByText(/has \/rules now/)).toBeVisible();

  await panel(page, "penny").getByRole("article", { name: "camel" }).first().getByRole("button", { name: "Apply to be a mod" }).click();
  const form = page.getByRole("dialog", { name: "Become a moderator" });
  await expect(form).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { letChecksGo: () => void }).letChecksGo());
  await expect(form).toBeVisible();
  await expect(page.getByText("which the manifest doesn't have")).toHaveCount(0);
});
