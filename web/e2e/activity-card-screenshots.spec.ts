import { expect, type Page, test } from "@playwright/test";

/**
 * The Dashboard tab's "Show {bot}'s dashboard in Discord" card on an own-app bot in each state (dark only), at 1440 and 390, into
 * SHOTS_DIR. Run with `SHOTS=1 npx playwright test --project=screenshots e2e/activity-card-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string, width: number) =>
  page.screenshot({ path: `${DIR}/${name}-${width}.png`, fullPage: false, animations: "disabled" });

for (const width of [1440, 390]) {
  test(`the Show its dashboard in Discord card ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    const open = async (state: string) => {
      await page.goto(`/bots/bot_juniper?mock=activity&mockActivity=${state}&fast&tab=dashboard`);
      const region = page.getByRole("region", { name: "Dashboard", exact: true });
      await expect(region.getByRole("listitem").first()).toBeVisible();
      return region;
    };
    // The card's top just under the bot's header bar, so as much of it shows as fits.
    const top = (title: string) => region.getByText(title, { exact: true }).evaluate(el => {
      const card = el.closest(".rounded-xl")!;
      card.scrollIntoView({ block: "start" });
      let box: Element | null = card.parentElement;
      while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      (box ?? document.scrollingElement)?.scrollBy(0, -64);
    });
    let region = await open("todo");
    await expect(region.getByText("Show juniper's dashboard in Discord")).toBeVisible();
    await top("Show juniper's dashboard in Discord");
    await shot(page, "activity-1-todo", width);
    // Every step's end, with the note.
    await region.getByText(/Until Discord verifies your app/).scrollIntoViewIfNeeded();
    await shot(page, "activity-1b-todo-end", width);
    // The client secret step opens Settings.
    await region.getByRole("button", { name: /Give camelBots your app's client secret/ }).click();
    await expect(page.getByRole("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");

    region = await open("some");
    await top("Show juniper's dashboard in Discord");
    await shot(page, "activity-2-some", width);

    region = await open("done");
    await expect(region.getByText("Opens in Discord")).toBeVisible();
    await top("Opens in Discord");
    await shot(page, "activity-3-done", width);
    await region.getByRole("button", { name: "Show steps" }).click();
    await expect(region.getByRole("button", { name: "Hide steps" })).toBeVisible();
    await top("Show juniper's dashboard in Discord");
    await shot(page, "activity-4-done-open", width);
  });
}
