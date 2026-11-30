import { expect, test } from "@playwright/test";
import { REWARDS } from "../../src/shared/rewards";

test("free credits menu, page and notification switch are gated", async ({ page }) => {
  await page.goto("/?mock=seeded&mockReferrals=off&mockRewards=off&fast");
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menuitem", { name: "Get free credits" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "Notifications" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Notifications" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Free credit updates" })).toHaveCount(0);
  await page.goto("/free-credits?mock=seeded&mockReferrals=off&mockRewards=off&fast");
  await expect(page.getByRole("main")).toHaveText("Free credits aren't open yet.");
  await page.goto("/?mock=seeded&mockReferrals=on&mockRewards=on&fast");
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Get free credits", "Settings", "Sign out"]);
  await page.getByRole("menuitem", { name: "Get free credits" }).click();
  await expect(page).toHaveURL(/\/free-credits/);
  await expect(page.getByRole("heading", { name: "Get free credits" })).toBeVisible();
  await expect(page.getByText("Friends this month: 0 (up to 10)")).toBeVisible();
  // The mock's 8 people, under the cap of the day (15 a month since 2026-11-29: src/shared/rewards.ts).
  await expect(page.getByText(`People this month: 8 (up to ${REWARDS.person.cap})`)).toBeVisible();
});

test("free credit updates have their own switch in Notifications", async ({ page }) => {
  await page.goto("/settings/notifications?mock=seeded&mockReferrals=on&fast");
  const toggle = page.getByRole("switch", { name: "Free credit updates" });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Tell me when a bot has a problem" })).toBeChecked();
  await expect(page.getByRole("switch", { name: "Tips for getting my bots used" })).toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
});

test("the old address goes to the free credits page", async ({ page }) => {
  await page.goto("/referrals?mock=seeded&mockReferrals=on&mockRewards=on&fast");
  await expect(page).toHaveURL(/\/free-credits/);
  await expect(page.getByRole("heading", { name: "Get free credits" })).toBeVisible();
});

test("a code from a link fills the box, adds credits once and says what went wrong", async ({ page }) => {
  await page.goto("/free-credits?mock=seeded&mockReferrals=on&mockRewards=on&fast&code=CAMEL50");
  const box = page.getByRole("textbox", { name: "Your code" });
  await expect(box).toHaveValue("CAMEL50");
  await page.getByRole("button", { name: "Add credits" }).click();
  await expect(page.getByRole("status")).toHaveText("25 credits added to your balance. They last 30 days.");
  await page.getByRole("button", { name: "Add credits" }).click();
  await expect(page.getByRole("alert")).toHaveText("You've already used this code.");
  await box.fill("NOPE");
  await page.getByRole("button", { name: "Add credits" }).click();
  await expect(page.getByRole("alert")).toHaveText("That code doesn't work. Check the spelling and try again.");
});

test("invite landing signs in with attribution and shows one welcome toast", async ({ page }) => {
  await page.goto("/r/ABCD2345?mock=new&fast");
  await expect(page.getByRole("heading", { name: "Alex invited you to camelBot" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await expect(page.getByText("Welcome! You and Alex each get 25 credits when you send your first message to camel-builder.")).toBeVisible();
  await expect(page).not.toHaveURL(/referred=1/);
  await page.reload();
  await expect(page.getByText("Welcome! You and Alex each get 25 credits when you send your first message to camel-builder.")).toHaveCount(0);
});

test("invalid and nonreward links make no promise; signed-in landing offers the app", async ({ page }) => {
  await page.goto("/r/UNKNOWN?mock=new&fast");
  await expect(page.getByText("This invite link doesn't work any more. You can still sign up, free.")).toBeVisible();
  await page.goto("/r/OFF?mock=new&fast");
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
  await expect(page.getByText(/25 (free )?credits/)).toHaveCount(0);
  await page.goto("/r/ABCD2345?mock=seeded&fast");
  await expect(page.getByRole("link", { name: "Open camelBot" })).toBeVisible();
});
