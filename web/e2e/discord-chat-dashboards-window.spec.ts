import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

const title = "Your bots can have dashboards now";
const dialog = (page: Page) => page.getByRole("dialog", { name: title });
const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const told = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}").announcement?.actions ?? []);
const turns = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}").chat?.length ?? 0);
const bars = (page: Page) => page.getByRole("region", { name: /Your bots can talk in voice chat now|Invite friends, get .* free credits|Post videos, get 5 times the free AI/, includeHidden: true });

const open = async (page: Page) => {
  await page.clock.install({ time: "2026-11-12T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/?mock=seeded&fast&mockAnnouncement=dashboards");
  await expect(dialog(page)).toBeVisible();
  await expect.poll(() => told(page)).toEqual(["shown"]);
};

test("the window shows once in the chat, with no announcement bar, and Escape closes it across a reload", async ({ page }) => {
  await open(page);
  await expect(bars(page)).toHaveCount(0);
  // /api/me leaves it out as soon as it shows. The window can still be dismissed.
  expect((await page.evaluate(() => (window as unknown as MockWindow).api.me()))?.announcements).not.toContain("dashboards-2026-11");
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(() => told(page)).toEqual(["shown", "dismissed"]);
  await expect(bars(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual(["shown", "dismissed"]);
});

for (const way of ["Close", "outside"] as const) {
  test(`${way} dismisses the window`, async ({ page }) => {
    await open(page);
    if (way === "Close") await dialog(page).getByRole("button", { name: "Close", exact: true }).click();
    else await page.mouse.click(8, 8);
    await expect(dialog(page)).toHaveCount(0);
    await expect.poll(() => told(page)).toEqual(["shown", "dismissed"]);
  });
}

test("Show me opens the panel bot's Dashboard side and start card without composing or sending a message", async ({ page }) => {
  await open(page);
  const before = await turns(page);
  await dialog(page).getByRole("button", { name: "Show me", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  const preview = page.getByRole("region", { name: "penny's dashboard", exact: true });
  await expect(preview).toBeVisible();
  await expect(preview.getByRole("navigation", { name: "Preview" }).getByRole("button", { name: /^Dashboard/ })).toHaveAttribute("aria-current", "page");
  await expect(preview.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  await expect(box(page)).toHaveValue("");
  await expect(page.locator("[data-chat-status]")).toHaveAttribute("data-chat-status", "ready");
  expect(await turns(page)).toBe(before);
  await expect.poll(() => told(page)).toEqual(["shown", "tried"]);
  await expect(bars(page)).toHaveCount(0);
});

test("a reload without closing still consumes the one showing", async ({ page }) => {
  await open(page);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual(["shown"]);
});


test("below 900 px, Show me opens the Dashboard side over the chat", async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 900 });
  await open(page);
  await dialog(page).getByRole("button", { name: "Show me", exact: true }).click();
  const preview = page.getByRole("region", { name: "penny's dashboard", exact: true });
  await expect(preview.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  expect(await preview.evaluate(element => getComputedStyle(element).position)).toBe("fixed");
  await expect(preview.getByRole("button", { name: "Back to the chat" })).toBeVisible();
});

test("the usual mock account doesn't get the window", async ({ page }) => {
  await page.clock.install({ time: "2026-11-12T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual([]);
});
