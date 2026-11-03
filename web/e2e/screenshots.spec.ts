import { expect, type Locator, type Page, test } from "@playwright/test";

/** Every screen (dark only), at 1440 and 390, into SHOTS_DIR. Run with `npm run shots`. */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

/** A paste into a box, as the clipboard would give it. */
const paste = (box: Locator, text: string) =>
  box.evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData("text", value);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);

const shot = (page: Page, name: string, width: number) =>
  page.screenshot({ path: `${DIR}/${name}-${width}.png`, fullPage: false, animations: "disabled" });

for (const width of [1440, 390]) {
  test(`screens ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    const mobile = width < 600;
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });

    await page.goto("/?mock=new&fast");
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    await shot(page, "01-signed-out", width);

    // The create flow, a step at a time.
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
    await page.getByRole("button", { name: "Dice roller", exact: true }).click();
    await shot(page, "02-create-describe", width);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Choose how your bot appears in Discord" })).toBeVisible();
    await shot(page, "03-create-app", width);

    // Home: the chat with camel-builder.
    await page.goto("/?mock=seeded&fast");
    await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
    await shot(page, "04-chat", width);

    // A bot's page and its tabs.
    await page.goto("/bots/bot_quizzy?mock=seeded&fast");
    await expect(page.getByRole("tab", { name: "Activity" })).toBeVisible();
    await shot(page, "05-bot-activity", width);
    for (const [index, tab] of ["Versions", "Channels", "Settings"].entries()) {
      await page.getByRole("tab", { name: tab }).click();
      await expect(page.getByRole("tabpanel")).toBeVisible();
      await shot(page, `${String(6 + index).padStart(2, "0")}-bot-${tab.toLowerCase()}`, width);
    }

    // Switch app, on a bot with apps to pick from.
    await page.goto("/bots/bot_mochi?mock=apps&fast");
    await page.getByRole("tab", { name: "Settings" }).click();
    await page.getByRole("tabpanel").getByRole("button", { name: "Change" }).click();
    await expect(page.getByRole("dialog", { name: "Switch mochi's app" })).toBeVisible();
    await shot(page, "09-switch-app", width);

    // The team's dashboard, each tab's whole page.
    await page.goto("/ops?mock=seeded&fast&mockOps=team");
    await expect(page.getByRole("table", { name: "Share of each sign-up week who came back, by weeks since they signed up" })).toBeVisible();
    await page.screenshot({ path: `${DIR}/10-ops-growth-${width}.png`, fullPage: true, animations: "disabled" });
    await page.getByRole("tab", { name: "Usage" }).click();
    await expect(page.getByRole("table", { name: "Bots" }).getByRole("row").nth(1)).toBeVisible();
    await expect(page.getByRole("table", { name: "Largest servers" })).toBeVisible();
    await page.screenshot({ path: `${DIR}/11-ops-usage-${width}.png`, fullPage: true, animations: "disabled" });
    await page.getByRole("tab", { name: "Money" }).click();
    await expect(page.getByRole("region", { name: "Sales per day" }).getByRole("img")).toBeVisible();
    await page.screenshot({ path: `${DIR}/11a-ops-money-${width}.png`, fullPage: true, animations: "disabled" });
    await page.getByRole("tab", { name: "Support" }).click();
    await expect(page.getByRole("table", { name: "People who got stuck" }).getByRole("row").nth(1)).toBeVisible();
    await expect(page.getByRole("table", { name: "Needs a look" })).toBeVisible();
    await page.screenshot({ path: `${DIR}/11b-ops-support-${width}.png`, fullPage: true, animations: "disabled" });
    await page.getByRole("tab", { name: "Health" }).click();
    await expect(page.getByRole("region", { name: "Bot profiler" }).getByRole("meter")).toBeVisible();
    await expect(page.getByRole("region", { name: "Watcher findings" }).getByRole("listitem")).toHaveCount(3);
    await page.screenshot({ path: `${DIR}/12-ops-health-${width}.png`, fullPage: true, animations: "disabled" });
    await page.getByRole("tab", { name: "Triage" }).click();
    await page.getByRole("table", { name: "Problems with an issue" }).getByRole("row", { name: /Bot events failing/ }).getByRole("button", { expanded: false }).click();
    await expect(page.getByRole("heading", { name: "What is wrong" })).toBeVisible();
    await page.screenshot({ path: `${DIR}/12b-ops-triage-${width}.png`, fullPage: true, animations: "disabled" });
    // Just after a release: before the profiler's first rounds and the servers' first count, the cards say so.
    await page.goto("/ops?mock=seeded&fast&mockOps=fresh&tab=usage");
    await expect(page.getByRole("region", { name: "Largest servers" }).getByText(/^Shows after the next count/)).toBeVisible();
    await page.screenshot({ path: `${DIR}/13-ops-usage-fresh-${width}.png`, fullPage: true, animations: "disabled" });
    // Before paid credits launch: nothing sold, nobody's balance read; the AI bill still shows.
    await page.goto("/ops?mock=seeded&fast&mockOps=unsold&tab=money");
    await expect(page.getByText("No sales yet. Everything here starts with the first purchase once paid credits launch.")).toBeVisible();
    await page.screenshot({ path: `${DIR}/13a-ops-money-unsold-${width}.png`, fullPage: true, animations: "disabled" });
    // A week like production's: many bots flagged, many people stuck; the 10 most serious first.
    await page.goto("/ops?mock=seeded&fast&mockOps=busy&tab=support");
    await expect(page.getByRole("button", { name: /^Show all \d+$/ }).first()).toBeVisible();
    await page.screenshot({ path: `${DIR}/14-ops-support-busy-${width}.png`, fullPage: true, animations: "disabled" });
  });
}

/** Get help, the email and account settings, each state, at 1440 and 390. */
for (const width of [1440, 390]) {
  test(`get help ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    const mobile = width < 768;
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });
    const rail = page.getByRole("navigation", { name: "camel-builder and your bots" });
    const dialog = page.getByRole("dialog");
    const shown = new Set<string>();
    const toBottom = () => dialog.locator("form > div").first().evaluate((body) => body.scrollTo(0, body.scrollHeight));
    const fill = async () => {
      await dialog.getByRole("combobox", { name: "What do you need help with?" }).click();
      await expect(page.getByRole("option", { name: "Something else" })).toBeVisible();
      if (!shown.has("topics")) {
        shown.add("topics");
        await shot(page, "get-help-topics", width);
      }
      await page.getByRole("option", { name: "My bot isn't working" }).click();
      await dialog.getByText("I'm blocked").click();
      await dialog.getByRole("textbox", { name: "What's going on?" }).fill(
        "mochi stopped answering /mochi roll\n\nSince this morning, /mochi roll in #dice-tower only gets \"The application did not respond\". Yesterday it rolled right away.",
      );
    };

    // The rail's Get help, on hover (and its tooltip).
    await page.goto("/bots/bot_mochi?mock=seeded&fast");
    await expect(page.getByRole("heading", { level: 1, name: "mochi", exact: true })).toBeVisible();
    if (width >= 600) {
      await rail.getByRole("button", { name: "Get help" }).hover();
      await expect(page.getByRole("tooltip", { name: "Get help" })).toBeVisible();
      await shot(page, "get-help-rail-hover", width);
    }

    // State A: an email on file (Discord's), opened from mochi's page: what's required, the lists, then filled in.
    await rail.getByRole("button", { name: "Get help" }).click();
    await expect(dialog.getByRole("heading", { name: "Get help" })).toBeVisible();
    await dialog.getByRole("button", { name: "Send request" }).click();
    await expect(dialog.getByText("This field is required")).toHaveCount(2);
    await shot(page, "get-help-required", width);
    await dialog.getByRole("combobox", { name: "Which bot?" }).click();
    await expect(page.getByRole("option", { name: "Not about a specific bot" })).toBeVisible();
    await shot(page, "get-help-bots", width);
    await page.keyboard.press("Escape");
    await fill();
    await shot(page, "get-help-email", width);
    await toBottom();
    await shot(page, "get-help-email-bottom", width);

    // Sent, with the email.
    await dialog.getByRole("button", { name: "Send request" }).click();
    await expect(dialog.getByRole("heading", { name: "Request sent" })).toBeVisible();
    await shot(page, "get-help-sent", width);
    await dialog.getByRole("button", { name: "Done" }).click();

    // State B: no email.
    await page.goto("/bots/bot_mochi?mock=seeded&fast&mockEmail=none");
    await rail.getByRole("button", { name: "Get help" }).click();
    await fill();
    await toBottom();
    await expect(dialog.getByText("Want a reply by email?")).toBeVisible();
    await shot(page, "get-help-no-email", width);

    // State C: adding one, the code on its way, three digits in.
    await dialog.getByRole("button", { name: "Add email" }).click();
    await dialog.getByRole("textbox", { name: "Email address" }).fill("pat@example.com");
    await shot(page, "get-help-add-email", width);
    await dialog.getByRole("button", { name: "Send code" }).click();
    await expect(dialog.getByText("We sent a 6-digit code to")).toBeVisible();
    await page.keyboard.type("481");
    await toBottom();
    await shot(page, "get-help-code", width);
    // Confirmed (the code pasted): back to A, with a green check.
    await paste(dialog.getByRole("textbox", { name: "Digit 1 of 6" }), "123456");
    await dialog.getByRole("button", { name: "Confirm" }).click();
    await expect(dialog.getByText("Email confirmed.")).toBeVisible();
    await toBottom();
    await shot(page, "get-help-confirmed", width);

    // Sent without an email.
    await page.goto("/?mock=seeded&fast&mockEmail=none");
    await rail.getByRole("button", { name: "Get help" }).click();
    await fill();
    await dialog.getByRole("button", { name: "Send request" }).click();
    await expect(dialog.getByRole("heading", { name: "Request sent" })).toBeVisible();
    await shot(page, "get-help-sent-no-email", width);
    await dialog.getByRole("button", { name: "Add an email for next time" }).click();
    await expect(dialog.getByRole("heading", { name: "Your email" })).toBeVisible();
    await shot(page, "get-help-sent-add-email", width);
    await page.keyboard.press("Escape");

    // The short account menu, then My account where the email now lives.
    await rail.getByRole("button", { name: "Rowan: your account" }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Settings", "Sign out"]);
    await expect(page.getByRole("menu")).toContainText("Signed in with Discord");
    await shot(page, "account-menu-no-email", width);
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("region", { name: "Settings", exact: true });
    const settingsNav = settings.getByRole("navigation", { name: "Settings", exact: true });
    if (mobile) {
      await expect(settings.getByRole("heading", { level: 1, name: "Settings", exact: true })).toBeVisible();
      await shot(page, "settings-list", width);
      await settingsNav.getByRole("link", { name: "My account", exact: true }).click();
    }
    const addEmail = settings.getByRole("button", { name: mobile ? "Email Add email" : "Add email", exact: true });
    await expect(addEmail).toBeVisible();
    await shot(page, "settings-account-no-email", width);
    await addEmail.click();
    await expect(page.getByRole("dialog", { name: "Your email" })).toBeVisible();
    await shot(page, "settings-add-email-dialog", width);

    await page.goto("/?mock=seeded&fast&mockEmail=discord");
    await rail.getByRole("button", { name: "Rowan: your account" }).click();
    await expect(page.getByRole("menu")).toContainText("rowan@example.com");
    await shot(page, "account-menu-email", width);
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    if (mobile) await settingsNav.getByRole("link", { name: "My account", exact: true }).click();
    const changeEmail = settings.getByRole("button", { name: mobile ? "Email rowan@example.com" : "Change", exact: true });
    await expect(changeEmail).toBeVisible();
    await shot(page, "settings-account-email", width);
    await changeEmail.click();
    await expect(dialog.getByRole("heading", { name: "Your email" })).toBeVisible();
    await shot(page, "settings-email-dialog", width);

    // All sections at both sizes, including Credits' embedded content and its paywall.
    await page.goto("/settings?mock=seeded&fast&mockCredits=1240&mockReferrals=on");
    await expect(settingsNav.getByRole("link", { name: /^Credits and usage/ })).toBeVisible();
    if (mobile) await shot(page, "settings-list-credits", width);
    for (const [section, name] of [["credits", "Credits and usage"], ["notifications", "Notifications"], ["language", "Language"]]) {
      await settingsNav.getByRole("link", { name: new RegExp(`^${name}`) }).click();
      await expect(settings.getByRole("heading", { level: 1, name, exact: true }).first()).toBeVisible();
      if (section === "credits") await expect(settings.getByRole("button", { name: "Buy credits" })).toBeVisible();
      if (section === "notifications") await expect(settings.getByRole("switch", { name: "Free credit updates" })).toBeVisible();
      await shot(page, `settings-${section}`, width);
      if (section === "credits") {
        await settings.getByRole("button", { name: "Buy credits" }).click();
        await expect(page.getByRole("dialog", { name: "Get more AI" })).toBeVisible();
        await shot(page, "settings-buy-credits", width);
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await expect(dialog).toBeHidden();
      }
      if (mobile) await settings.getByRole("button", { name: "Back to settings" }).click();
    }

    // Before the first bot, /new has no rail: Get help is its header's ?.
    await page.goto("/?mock=empty&fast&mockEmail=none");
    await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
    const help = page.getByRole("main").locator("header").getByRole("button", { name: "Get help" });
    if (width >= 600) {
      await help.hover();
      await expect(page.getByRole("tooltip", { name: "Get help" })).toBeVisible();
    }
    await shot(page, "new-page-get-help", width);
    await help.click();
    await expect(dialog.getByRole("heading", { name: "Get help" })).toBeVisible();
    await shot(page, "new-page-get-help-open", width);
    await dialog.getByRole("combobox", { name: "What do you need help with?" }).click();
    await page.getByRole("option", { name: "camel-builder got stuck" }).click();
    await dialog.getByRole("textbox", { name: "What's going on?" }).fill("I don't know what to type to make my first bot.");
    await dialog.getByRole("button", { name: "Send request" }).click();
    await expect(dialog.getByRole("heading", { name: "Request sent" })).toBeVisible();
    await shot(page, "new-page-get-help-sent", width);
  });
}
