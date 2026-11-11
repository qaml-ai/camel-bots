import { expect, test } from "@playwright/test";

test("phone: Show me opens the preview over the chat on its Dashboard side, without sending a message", async ({ page }) => {
  await page.clock.install({ time: "2026-11-12T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/?mock=seeded&fast&mockAnnouncement=dashboards");
  const window = page.getByRole("dialog", { name: "Your bots can have dashboards now" });
  await expect(window).toBeVisible();
  const turns = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}").chat?.length ?? 0);
  const before = await turns();
  await window.getByRole("button", { name: "Show me", exact: true }).tap();
  await expect(window).toHaveCount(0);
  const preview = page.getByRole("region", { name: "penny's dashboard", exact: true });
  await expect(preview).toBeVisible();
  await expect(preview.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  await expect(preview.getByRole("navigation", { name: "Preview" }).getByRole("button", { name: /^Dashboard/ })).toHaveAttribute("aria-current", "page");
  expect(await preview.evaluate(element => getComputedStyle(element).position)).toBe("fixed");
  await preview.getByRole("button", { name: "Back to the chat", exact: true }).tap();
  const box = page.getByRole("combobox", { name: "Message camel-builder" });
  await expect(box).toBeVisible();
  await expect(box).toHaveValue("");
  expect(await turns()).toBe(before);
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}").announcement?.actions)).toEqual(["shown", "tried"]);
});
