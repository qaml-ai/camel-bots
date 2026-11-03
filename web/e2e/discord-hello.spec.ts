import { expect, test, type Page } from "@playwright/test";

/**
 * A bot's hello at its first go-live (src/api/first-users.ts), on the "added to Discord" screen: the bot offers to say
 * hi in the channel it was added to. Post it, Copy it and Not now each tell the server (the mock keeps what it was told,
 * `helloTold`); Ask camel-builder opens the chat with the box filled. The mock offers it at every bot's first add (the
 * server only in the test's arm, and not when camel-builder offers it in the chat).
 */

const shot = process.env.HELLO_SHOTS;
const offer = (page: Page) => page.getByRole("dialog").getByRole("region", { name: "Want penny to say hi so your group knows it's there?" });
const told = (page: Page) =>
  page.evaluate(() => (JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}") as { bots?: Array<{ bot: { id: string }; helloTold?: string[] }> }).bots?.find((entry) => entry.bot.id === "bot_penny")?.helloTold ?? []);

/** penny, added to #tavern for the first time: the success screen. */
async function goLive(page: Page) {
  await page.goto("/bots/bot_penny?mock=seeded&fast");
  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  await page.getByRole("combobox", { name: "Server" }).selectOption({ label: "Dice Goblins" });
  await page.getByRole("button", { name: "Authorize" }).click();
  await page.getByRole("dialog", { name: "Where should penny work?" }).getByRole("button", { name: "Add penny to #tavern" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /penny is live in #tavern/ })).toBeVisible();
}

test("Post it: the hello goes out as the bot, and the screen links to it", async ({ page }) => {
  await goLive(page);
  await expect(offer(page)).toBeVisible();
  await expect(offer(page)).toContainText("It would post this in #tavern. Ask camel-builder to change the words or the channel.");
  await expect(offer(page).locator("blockquote")).toHaveText(/^Hi, I'm penny\. Here's what I can do:\n- \/penny /);
  await expect(offer(page).getByRole("button")).toHaveText(["Ask camel-builder", "Post it", "Copy it", "Not now"]);
  // Above the screen's own buttons, which stay as they were.
  const box = (await offer(page).boundingBox())!;
  const open = (await page.getByRole("dialog").getByRole("link", { name: "Open in Discord" }).boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(open.y);
  if (shot) await page.getByRole("dialog").screenshot({ path: `${shot}/hello-success-screen.png` });
  await expect.poll(() => told(page)).toEqual(["shown"]);

  await offer(page).getByRole("button", { name: "Post it" }).click();
  await expect(offer(page)).toHaveCount(0);
  const done = page.getByRole("dialog").getByRole("status").filter({ hasText: "penny said hi in #tavern." });
  await expect(done).toBeVisible();
  await expect(done.getByRole("link", { name: "See it in Discord" })).toHaveAttribute("href", /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/);
  if (shot) await page.getByRole("dialog").screenshot({ path: `${shot}/hello-posted.png` });
  expect(await told(page)).toEqual(["shown", "post"]);

  // Once: another channel later offers nothing.
  await page.getByRole("dialog").getByRole("button", { name: "Back to builder" }).click();
  await page.getByRole("tab", { name: "Channels" }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Add to a channel" }).click();
  const another = page.getByRole("dialog", { name: "Add penny to another channel" });
  await another.getByRole("button", { name: /^Add penny to #/ }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /penny is live in #/ })).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("region")).toHaveCount(0);
});

test("Copy it copies the words, and posts nothing", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await goLive(page);
  const words = await offer(page).locator("blockquote").innerText();
  await offer(page).getByRole("button", { name: "Copy it" }).click();
  await expect(page.getByRole("dialog").getByRole("status").filter({ hasText: "Copied. Paste it in #tavern." })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(words);
  await expect.poll(() => told(page)).toEqual(["shown", "copied"]);
});

test("Not now closes it for good", async ({ page }) => {
  await goLive(page);
  await offer(page).getByRole("button", { name: "Not now" }).click();
  await expect(offer(page)).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("heading", { name: /penny is live in #tavern/ })).toBeVisible();
  await expect.poll(() => told(page)).toEqual(["shown", "dismissed"]);
});

test("Ask camel-builder opens the chat about the bot, with the box ready to say what to change", async ({ page }) => {
  await goLive(page);
  await offer(page).getByRole("button", { name: "Ask camel-builder" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("combobox", { name: "Message camel-builder" })).toHaveValue("@penny change the hello post ");
});

/** In the chat: camel-builder's hello card (post_hello), asked of the mock with "say hi". */
const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const chatCard = (page: Page) => page.getByRole("log", { name: "Messages with camel-builder" }).getByText("mochi is live in Dice Goblins. Want mochi to say hi so your group knows it's there? It would post this in #dice-tower. Reply to change the words or the channel.");
async function askHello(page: Page) {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await box(page).fill("@mochi say hi in its channel");
  await box(page).press("Enter");
  await expect(chatCard(page)).toBeVisible({ timeout: 15_000 });
}

test("in the chat: camel-builder's card shows the offer and the words; Post it posts, and the card says where", async ({ page }) => {
  await askHello(page);
  const card = chatCard(page).locator("..");
  await expect(card.locator("blockquote")).toHaveText(/^Hi, I'm mochi\. Here's what I can do:\n- \/mochi roll/);
  await expect(card.getByRole("button")).toHaveText(["Post it", "Copy it", "Not now"]);
  if (shot) await page.getByRole("log", { name: "Messages with camel-builder" }).screenshot({ path: `${shot}/hello-chat-card.png` });
  await card.getByRole("button", { name: "Post it" }).click();
  await expect(page.getByText("Posted in #dice-tower.")).toBeVisible();
  await expect(page.getByRole("log", { name: "Messages with camel-builder" }).getByRole("link", { name: "See it in Discord" })).toHaveAttribute("href", /^https:\/\/discord\.com\/channels\//);
  await expect(page.getByText("@mochi said hi in #dice-tower.")).toBeVisible();
  if (shot) await page.getByRole("log", { name: "Messages with camel-builder" }).screenshot({ path: `${shot}/hello-chat-posted.png` });
});

test("in the chat: a clear yes typed is Post it; other words go to camel-builder and close the card", async ({ page }) => {
  await askHello(page);
  await box(page).fill("yes");
  await box(page).press("Enter");
  await expect(page.getByText("Posted in #dice-tower.")).toBeVisible();
  await expect(page.getByRole("log", { name: "Messages with camel-builder" }).getByText("yes", { exact: true })).toHaveCount(0);

  await box(page).fill("@mochi say hi again");
  await box(page).press("Enter");
  await expect(chatCard(page)).toHaveCount(1, { timeout: 15_000 });
  await box(page).fill("@mochi make it shorter");
  await box(page).press("Enter");
  await expect(page.getByText("Not answered: you sent a new message")).toBeVisible();
});

test("a link that asks camel-builder about a bot (a DM card's Ask camel-builder) opens the chat with its words", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=seeded&fast&ask=change+the+hello+post+");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("combobox", { name: "Message camel-builder" })).toHaveValue("@penny change the hello post ");
});
