import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * A bot's dashboard at full size, for its owner (/bots/$botId/dashboard), against the mock's example pages: what is
 * live in one of its servers, and with `preview=true` the unpublished draft under its bar, looked at as the owner, an
 * admin or a member. The frame around the page (the list of pages, the server menu) is page/frame.tsx.
 */

const open = (page: Page, extra = "", bot = "bot_mochi", mock = "seeded") => page.goto(`/bots/${bot}/dashboard?mock=${mock}&fast${extra}`);
/** A page in the frame's list. */
const inList = (page: Page, title: string) => page.getByRole("navigation").getByRole("button", { name: title });
/** How a control draws its focus just now: its outline's style, and its shadow (a ring drawn as one). */
const focusRing = (control: Locator) => control.evaluate(el => [getComputedStyle(el).outlineStyle, getComputedStyle(el).boxShadow]);
const COZY_CORNER = "900000000000000001";
const DICE_GOBLINS = "900000000000000002";
/** Someone else's server, where they added mochi with its public link (`?mock=other-server`). First in mochi's list. */
const NIGHT_OWLS = "890000000000000001";
/** The owner's Dashboard tab on the bot's page. */
const tabOf = async (page: Page, mock: string) => {
  await page.goto(`/bots/bot_mochi?mock=${mock}&fast`);
  await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
  return page.getByRole("region", { name: "Dashboard", exact: true });
};
/**
 * Watches the unsaved bar from before the page loads: counts each shake of its box (a Web Animations call), and each
 * time the bar says its line ("Save or reset your changes first.", put in anew for each press held back) notes whether
 * its box was red as it said it. The red lasts 1.4s from the last press, and a busy machine can spend that between a
 * press and the test's next look, so the test reads this note, which stays.
 */
const watchBar = (page: Page) => page.addInitScript(() => {
  const real = Element.prototype.animate;
  const seen = window as unknown as { shakes: number; asks: boolean[] };
  seen.shakes = 0;
  seen.asks = [];
  Element.prototype.animate = function (this: Element, ...given: Parameters<Element["animate"]>) {
    if (this.classList.contains("dash-save-box")) seen.shakes++;
    return real.apply(this, given);
  };
  // Called right after the line goes in, in the same task, so before anything the bar's timer does.
  new MutationObserver(records => {
    for (const node of records.flatMap(record => [...record.addedNodes])) {
      const box = node instanceof Element && node.matches(".dash-save > [role=alert]") ? node.parentElement?.querySelector(".dash-save-box") : null;
      if (!box) continue;
      const probe = box.appendChild(document.createElement("i"));
      probe.style.backgroundColor = "var(--destructive)";
      const want = getComputedStyle(probe).backgroundColor;
      probe.remove();
      seen.asks.push(getComputedStyle(box).backgroundColor === want);
    }
  }).observe(document, { childList: true, subtree: true });
});
const shakes = (page: Page) => page.evaluate(() => (window as unknown as { shakes: number }).shakes);
/** Each time the bar said its line so far, whether its box was red then (watchBar). */
const asks = (page: Page) => page.evaluate(() => (window as unknown as { asks: boolean[] }).asks);
/** Opens the role setting's list in the open page's Settings: the list opens from its field. */
const openRoles = (page: Page) => page.getByRole("combobox", { name: "Roles to ping", exact: true }).click();
/** A choice in that list: each server has its own roles. A role is drawn as Discord draws one, without the "@". */
const role = (page: Page, name: string) => page.getByRole("listbox", { name: "Choices for Roles to ping", exact: true }).getByRole("option", { name });

test("the leaderboard: stats, table and chart; bot text is text; Manage has the button and the settings", { tag: "@smoke" }, async ({ page }) => {
  await open(page);
  await expect(page.getByRole("heading", { name: "Leaderboard" }).first()).toBeVisible();
  await expect(page.getByText("Players", { exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  // A name that looks like HTML shows as written, and creates no element.
  await expect(page.getByRole("cell", { name: "@<b>sneaky</b>" })).toBeVisible();
  await expect(page.locator("td b")).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Points per day" })).toBeVisible();
  const manage = page.getByRole("tab", { name: "Manage" });
  await manage.click();
  // Pressed first thing on a fresh page, a tab shows no ring: a ring is the keyboard's. The arrow keys bring it.
  await expect(manage).toBeFocused();
  expect((await focusRing(manage))[0]).toBe("none");
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: "This week" })).toBeFocused();
  expect((await focusRing(page.getByRole("tab", { name: "This week" })))[0]).toBe("solid");
  await page.keyboard.press("ArrowRight");
  await expect(manage).toBeFocused();
  expect((await focusRing(manage))[0]).toBe("solid");
  await expect(page.getByRole("button", { name: "Reset this week" })).toBeVisible();
  await expect(page.getByLabel("Greeting", { exact: true })).toBeVisible(); // <Settings/>: the bot's settings, as rows
  // A switch is the size of Discord's own.
  const enabled = page.getByRole("switch").first();
  await expect.poll(() => enabled.evaluate(el => [el.getBoundingClientRect().width, el.getBoundingClientRect().height])).toEqual([48, 24]);
  // While Settings save, their fields are off, and none of them fades: not the switch, not a select.
  const pale = () => page.locator("fieldset.dash-settings-set").evaluate((set: HTMLFieldSetElement) => {
    set.disabled = true;
    const fields = [...set.querySelectorAll(".dash-switch, .dash-input, .dash-select")];
    const seen = { fields: fields.length, selects: set.querySelectorAll("button.dash-select:disabled").length, pale: fields.filter(field => getComputedStyle(field).opacity !== "1").length };
    set.disabled = false;
    return seen;
  });
  await expect.poll(async () => {
    const seen = await pale();
    return seen.fields > 2 && seen.selects > 0 && seen.pale === 0 ? "none pale" : JSON.stringify(seen);
  }).toBe("none pale");
  // What is live has no preview bar, and is only ever looked at as the owner.
  await expect(page.getByText("Preview of mochi's dashboard")).toHaveCount(0);
  await expect(page.getByText("Test data. Only you see this.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^View as/ })).toHaveCount(0);
  // A changed switch has "Reset" beside it, 12px away like beside any other field: room for the switch's ring.
  await enabled.click();
  const gap = await enabled.evaluate(el => {
    const reset = el.closest(".dash-setting")!.querySelector(".dash-setting-reset")!;
    return Math.round(el.getBoundingClientRect().left - reset.getBoundingClientRect().right);
  });
  expect(gap).toBe(12);
});

test("a danger button confirms first, then calls the method and the table refetches", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await page.getByRole("tab", { name: "Manage" }).click();
  await page.getByRole("button", { name: "Reset this week" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Clear every score in this server?");
  // The window is Discord's: 400px wide, its two buttons at its right end at their own widths (96px at least, as
  // Discord's footers have them), 8px apart, the one that acts on the right; the keyboard on Go back.
  const cancel = dialog.getByRole("button", { name: "Go back" });
  await expect(cancel).toBeFocused();
  // Its width as laid out: the window is still growing in as this reads it.
  const width = (control: Locator) => control.evaluate((el: HTMLElement) => el.offsetWidth);
  expect(await width(dialog)).toBe(400);
  // Where a button lies in the window (inside its 1px edge), and its own width: as wide as its words, 96px at least.
  const place = (control: Locator) => control.evaluate((el: HTMLElement) => {
    const at = { left: el.offsetLeft, right: el.offsetLeft + el.offsetWidth, top: el.offsetTop, width: el.offsetWidth };
    const was = el.style.width;
    el.style.width = "max-content";
    const own = el.offsetWidth;
    el.style.width = was;
    return { ...at, own };
  });
  const back = await place(cancel), act = await place(dialog.getByRole("button", { name: "Reset this week" }));
  // 24px of padding inside its 1px edge (398px across inside it): the action ends 24px from that edge, Go back 8px
  // before it on the same line, neither stretched.
  expect(act.right).toBe(398 - 24);
  expect(act.left - back.right).toBe(8);
  expect(back.top).toBe(act.top);
  expect(back.width).toBe(back.own);
  expect(act.width).toBe(act.own);
  expect(back.width).toBeGreaterThanOrEqual(96);
  await cancel.click();
  await expect(dialog).toHaveCount(0);
  // The cross at its top right does what Go back does. A 32px box to press with an 18px drawing in it (the app's one
  // close cross), its middle 29px from the window's right edge (28px inside its 1px edge) and on the title's first
  // line, 37px from its top (24px of padding and half the title's 24px line, inside its 1px edge).
  await page.getByRole("button", { name: "Reset this week" }).click();
  const cross = dialog.getByRole("button", { name: "Close window", exact: true });
  expect(await cross.evaluate((el: HTMLElement) => {
    const box = el.getBoundingClientRect(), mark = el.querySelector("svg")!.getBoundingClientRect(), win = el.closest(".dash-modal")!.getBoundingClientRect();
    // The window is still growing in as this reads it, so the distances are taken at its own scale.
    const scale = win.width / (el.closest(".dash-modal") as HTMLElement).offsetWidth;
    const round = (px: number) => Math.round((px / scale) * 2) / 2;
    return [el.offsetWidth, el.offsetHeight, round(mark.width), round(win.right - (box.left + box.width / 2)), round(box.top + box.height / 2 - win.top)];
  })).toEqual([32, 32, 18, 29, 37]);
  await cross.click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("tab", { name: "This week" }).click();
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible(); // cancelled twice: nothing changed
  await page.getByRole("tab", { name: "Manage" }).click();
  await page.getByRole("button", { name: "Reset this week" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Reset this week" }).click();
  await page.getByRole("tab", { name: "This week" }).click();
  await expect(page.getByText("No points yet")).toBeVisible();
});

test("the tickets page: a form with a confirm, and the list refetches without the closed ticket", async ({ page }) => {
  await open(page, "&page=tickets");
  await expect(page.getByRole("heading", { name: "Tickets", exact: true }).first()).toBeVisible();
  await expect(page.getByText("Ban appeal")).toBeVisible();
  await expect(page.getByText("Role <i>missing</i> after verifying")).toBeVisible();
  await expect(page.getByRole("button", { name: "Close ticket", exact: true })).toHaveCount(3);
  // Down a list every row's button is the grey one: blurple is for the one main thing on a view.
  expect(await page.getByRole("button", { name: "Close ticket", exact: true }).first().evaluate(el => {
    const tile = document.createElement("i");
    tile.style.background = "var(--dc-tile)";
    el.after(tile);
    const same = getComputedStyle(el).backgroundColor === getComputedStyle(tile).backgroundColor;
    tile.remove();
    return same;
  })).toBe(true);
  // Who opened a ticket and when are one line.
  await expect(page.getByText("by @mika · 25 minutes ago", { exact: true })).toBeVisible();
  await page.getByLabel("Reason").first().fill("Sorted out");
  await page.getByRole("button", { name: "Close ticket", exact: true }).first().click();
  // The window's cross is always "Close window": never a second Cancel, never the action's own word.
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("button", { name: "Go back", exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Close window", exact: true })).toHaveCount(1);
  await dialog.getByRole("button", { name: "Close ticket", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Close ticket", exact: true })).toHaveCount(2);
  await expect(page.getByText("Can't see the #rules channel")).toHaveCount(0);
});

test("the list of pages opens each, and the address keeps the open one", async ({ page }) => {
  await open(page);
  await expect(inList(page, "Leaderboard")).toHaveAttribute("aria-current", "page");
  await inList(page, "Tickets").click();
  await expect(page).toHaveURL(/[?&]page=tickets/);
  await expect(page.getByText("Ban appeal")).toBeVisible();
  await expect(inList(page, "Tickets")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("cell", { name: "@mika" })).toHaveCount(0);
  // A page the bot doesn't have: its first one.
  await open(page, "&page=nope");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(inList(page, "Leaderboard")).toHaveAttribute("aria-current", "page");
});

test("the server is in the address: each server's page has that server's settings", async ({ page }) => {
  await open(page, `&server=${COZY_CORNER}`, "bot_mochi", "looks");
  await page.getByRole("tab", { name: "Manage" }).click();
  await openRoles(page);
  await expect(role(page, "Mods")).toBeVisible();
  await expect(role(page, "Game Master")).toHaveCount(0);
  await open(page, `&server=${DICE_GOBLINS}`, "bot_mochi", "looks");
  await page.getByRole("tab", { name: "Manage" }).click();
  await openRoles(page);
  await expect(role(page, "Game Master")).toBeVisible();
  await expect(role(page, "Mods")).toHaveCount(0);
  // No server, or one the bot isn't in: its first one.
  for (const server of ["", "&server=900000000000000009"]) {
    await open(page, server, "bot_mochi", "looks");
    await page.getByRole("tab", { name: "Manage" }).click();
    await openRoles(page);
    await expect(role(page, "Game Master")).toBeVisible();
  }
});

test("the frame's server menu changes the server, and the address follows", async ({ page }) => {
  await open(page, "", "bot_mochi", "looks");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  const menu = page.getByRole("group", { name: "Server", exact: true }).getByRole("button");
  await menu.click();
  await page.getByRole("menuitemradio", { name: "Cozy Corner" }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]server=${COZY_CORNER}`));
  await page.getByRole("tab", { name: "Manage" }).click();
  await openRoles(page);
  await expect(role(page, "Mods")).toBeVisible();
  await expect(role(page, "Game Master")).toHaveCount(0);
});

test("a server someone else added the bot to: the dashboards read the owner's own servers, never that one", async ({ page }) => {
  // Night Owls is first in the bot's list, and its pages refuse the bot's owner. The tab lists what is live all the same.
  const tab = await tabOf(page, "other-server");
  await expect(tab.getByRole("listitem")).toHaveCount(3);
  await expect(tab.getByRole("listitem").filter({ hasText: "Leaderboard" })).toContainText("Server members");
  await expect(tab.getByRole("listitem").filter({ hasText: "Tickets" })).toContainText("Server admins");
  await expect(tab.getByText("Couldn't load this")).toHaveCount(0);
  await expect(tab.getByText("Not live yet")).toHaveCount(0);
  // At full size the page is the first own server's, and the menu offers the owner's servers only.
  await open(page, "", "bot_mochi", "other-server");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  const menu = page.getByRole("group", { name: "Server", exact: true }).getByRole("button");
  await expect(menu).toContainText("Dice Goblins");
  await menu.click();
  await expect(page.getByRole("menuitemradio")).toContainText(["Dice Goblins", "Cozy Corner"]);
  await expect(page.getByRole("menuitemradio", { name: "Night Owls" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // Its id in the address is a server the owner cannot look at: the first of their own, as for any unknown id.
  await open(page, `&server=${NIGHT_OWLS}`, "bot_mochi", "other-server");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(menu).toContainText("Dice Goblins");
  await expect(page.getByText("Couldn't load this")).toHaveCount(0);
});

test("a bot that is only in other people's servers: the tab lists its draft and says nothing about live, and no server opens at full size", async ({ page }) => {
  const tab = await tabOf(page, "other-server-only");
  // The draft's pages, and Add a page. Those servers may well have them, so no row says "Not live yet".
  await expect(tab.getByRole("listitem")).toHaveCount(4);
  await expect(tab.getByText("Couldn't load this")).toHaveCount(0);
  await expect(tab.getByText("Not live yet")).toHaveCount(0);
  // Each row opens as the draft: there is no server the owner can look at.
  await expect(tab.getByRole("listitem").filter({ hasText: "Leaderboard" }).getByRole("link")).toHaveAttribute("href", /\/bots\/bot_mochi\/dashboard\?page=index&preview=true$/);
  await expect(tab.getByRole("listitem").filter({ hasText: "Game night" }).getByRole("link")).toHaveAttribute("href", /\/bots\/bot_mochi\/dashboard\?page=game-night&preview=true$/);
  await open(page, "", "bot_mochi", "other-server-only");
  await expect(page.getByText("Add this bot to a server to see its page there.")).toBeVisible();
  await expect(page.getByText("Couldn't load this")).toHaveCount(0);
});

test("preview=true: the draft with its test data, under a bar that says so", async ({ page }) => {
  await open(page, "&preview=true");
  await expect(page.getByRole("heading", { level: 1, name: "Preview of mochi's dashboard" })).toBeVisible();
  await expect(page.getByText("Test data. Only you see this.")).toBeVisible();
  await expect(page.getByRole("cell", { name: "@rowan" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "@mika" })).toHaveCount(0);
  // The draft's own page is in the list.
  await expect(inList(page, "Game night")).toBeVisible();
  // Nothing new to publish: no chip, and no Publish.
  await expect(page.getByText("Unpublished changes")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Publish/ })).toHaveCount(0);
  // A page's Settings form is the test server's.
  await page.getByRole("tab", { name: "Manage" }).click();
  await expect(page.getByLabel("Greeting", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to chat" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("combobox", { name: "Message camel-builder" })).toHaveValue("@mochi ");
});

test("a draft with changes: the bar says so, and Publish puts them live", async ({ page }) => {
  await open(page, "&preview=true&mockDraft=changed");
  await expect(page.getByRole("heading", { level: 1, name: "Preview of mochi's dashboard" })).toContainText("Unpublished changes");
  const publish = page.getByRole("button", { name: /^Publish/ });
  await publish.click();
  await expect(page.getByText("mochi is updated in Discord")).toBeVisible();
  await expect(publish).toHaveCount(0);
  await expect(page.getByText("Unpublished changes")).toHaveCount(0);
});

test("View as: a member sees only the members' pages, an admin the admins' too, and Back to you returns", async ({ page }) => {
  await open(page, "&preview=true&page=tickets");
  await expect(page.getByRole("heading", { name: "Tickets", exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "View as you, the owner", exact: true }).click();
  await expect(page.getByRole("menuitemradio")).toContainText(["You, the owner", "You, as a server admin", "Sam, a member"]);
  await expect(page.getByRole("menuitemradio", { name: "You, the owner" })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: "Sam, a member" }).click();
  const bar = page.getByRole("status").filter({ hasText: "Viewing as" });
  await expect(bar).toHaveText(/Viewing as Sam, a member\. Pages Sam can't open are hidden\./);
  const asSam = page.getByRole("button", { name: "View as Sam, a member", exact: true });
  await expect(asSam).toBeVisible();
  // Edit is the owner's own: gone while the dashboard is shown as someone else has it. The bar is the way back.
  const edit = page.getByRole("button", { name: "Edit", exact: true });
  await expect(edit).toHaveCount(0);
  // The menu hands focus back to its button, and after a click the button shows no ring: a ring is the keyboard's.
  await expect(asSam).toBeFocused();
  expect(await focusRing(asSam)).toEqual(["none", "none"]);
  // The admins' pages are gone from the list, and the open one gives way to the first a member has.
  await expect(inList(page, "Leaderboard")).toHaveAttribute("aria-current", "page");
  await expect(inList(page, "Tickets")).toHaveCount(0);
  await expect(inList(page, "Game night")).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "@rowan" })).toBeVisible();
  await bar.getByRole("button", { name: "Back to you" }).click();
  await expect(bar).toHaveCount(0);
  await expect(edit).toBeVisible();
  await expect(inList(page, "Tickets")).toHaveAttribute("aria-current", "page");
  await expect(inList(page, "Game night")).toBeVisible();

  await page.getByRole("button", { name: "View as you, the owner", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "You, as a server admin" }).click();
  // The draft's Game night is only its owner's: an admin's list is without it, and the bar says what is hidden.
  await expect(bar).toHaveText(/Viewing as a server admin\. Pages only you can open are hidden\./);
  await expect(edit).toHaveCount(0);
  await expect(page.getByRole("button", { name: "View as a server admin", exact: true })).toContainText("Admin");
  await expect(inList(page, "Tickets")).toHaveAttribute("aria-current", "page");
  await expect(inList(page, "Game night")).toHaveCount(0);
});

test("View as is in the address: the draft opens as that person, a choice rewrites it in place, what's live ignores it", async ({ page }) => {
  await open(page, "&preview=true&page=tickets&as=member");
  const bar = page.getByRole("status").filter({ hasText: "Viewing as" });
  await expect(bar).toContainText("Viewing as Sam, a member.");
  await expect(inList(page, "Leaderboard")).toHaveAttribute("aria-current", "page");
  await expect(inList(page, "Tickets")).toHaveCount(0);

  // Another choice replaces the address: no step back for each person looked as.
  const steps = await page.evaluate(() => window.history.length);
  await page.getByRole("button", { name: "View as Sam, a member", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "You, as a server admin" }).click();
  await expect(bar).toContainText("Viewing as a server admin.");
  await expect(page).toHaveURL(/[?&]as=admin(&|$)/);
  await expect(inList(page, "Tickets")).toHaveAttribute("aria-current", "page");
  // The owner's own view is the address without it.
  await bar.getByRole("button", { name: "Back to you" }).click();
  await expect(bar).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]as=/);
  await expect(page).toHaveURL(/[?&]page=tickets(&|$)/);
  expect(await page.evaluate(() => window.history.length)).toBe(steps);

  // What's live is its owner's, whatever the address says: no bar, and no "View as" to pick from.
  await open(page, "&as=member");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^View as/ })).toHaveCount(0);
  await expect(inList(page, "Tickets")).toBeVisible();

  // A name the address made up is the owner's own view.
  await open(page, "&preview=true&as=nobody");
  await expect(page.getByRole("button", { name: "View as you, the owner", exact: true })).toBeVisible();
  await expect(bar).toHaveCount(0);
});

test("a failing data shows an inline error to retry, with what the bot said for its owner behind Details", async ({ page }) => {
  await open(page, "&pagesFail=top");
  const alert = page.getByRole("alert").filter({ hasText: "Couldn't load this" });
  await expect(alert).toContainText("Couldn't load this. Try again.");
  // The rest of the page still loaded: the stats and the chart did not wait for the table.
  await expect(page.getByText("Players", { exact: true })).toBeVisible();
  await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
  // What the bot said is one layer down, closed until asked for, and it comes under Retry.
  const details = alert.getByRole("button", { name: "Details", exact: true });
  const said = alert.getByText("Cannot read properties of undefined");
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(said).toBeHidden();
  const under = async () => (await details.boundingBox())!.y - ((box) => box.y + box.height)((await alert.getByRole("button", { name: "Retry" }).boundingBox())!);
  expect(await under()).toBeGreaterThan(0);
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(said).toBeVisible();
  await expect(said).toContainText("Run run_mock_7f3a");
  // The line is shown whole (it wraps, nothing is cut) and can be selected to copy.
  expect(await said.evaluate(el => [el.scrollWidth <= el.clientWidth, getComputedStyle(el).userSelect, getComputedStyle(el).fontSize, getComputedStyle(el).lineHeight])).toEqual([true, "text", "12px", "16px"]);
  await details.click();
  await expect(said).toBeHidden();

  // What the bot said is its owner's own. The draft looked at as a server admin or as a member has the plain sentence
  // and Retry, and no Details to open.
  for (const as of ["admin", "member"]) {
    await open(page, `&preview=true&as=${as}&pagesFail=top`);
    await expect(alert).toContainText("Couldn't load this. Try again.");
    await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Details", exact: true })).toHaveCount(0);
    await expect(page.getByText("Cannot read properties of undefined")).toHaveCount(0);
  }
});

test("a bot without a page of its own shows the Settings page made for it, live and as a draft", async ({ page }) => {
  await open(page, "", "bot_quizzy");
  await expect(page.getByRole("heading", { name: "Settings", exact: true }).first()).toBeVisible();
  await expect(inList(page, "Settings")).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("No settings yet.", { exact: true })).toBeVisible();
  // What is live is not camel-builder's to change from here.
  await expect(page.getByText("Ask camel-builder to add one.")).toHaveCount(0);
  // Never published: nothing is live, so it is looked at as its draft, whether or not the address says so.
  await open(page, "", "bot_penny");
  await expect(page.getByRole("heading", { level: 1, name: "Preview of penny's dashboard" })).toBeVisible();
  await expect(page.getByText("Add this bot to a server to see its page there.")).toHaveCount(0);
  await open(page, "&preview=true", "bot_penny");
  await expect(page.getByRole("heading", { level: 1, name: "Preview of penny's dashboard" })).toBeVisible();
  await expect(page.getByText("No settings yet.", { exact: true })).toBeVisible();
  await expect(page.getByText("Ask camel-builder to add one.", { exact: true })).toBeVisible();
  await expect(page.getByText("Unpublished changes")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Publish/ })).toHaveCount(0);
});

test("a narrow page: a Settings field the keyboard brings into view stops above the unsaved bar", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await open(page);
  await page.getByRole("tab", { name: "Manage" }).click();
  await page.getByRole("switch").first().click();
  // Narrow, the bar's button says "Save".
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
  // Down every field of Settings with Tab: none of them is left under the bar.
  let fields = 0;
  for (let step = 0; step < 16; step++) {
    await page.keyboard.press("Tab");
    const inSettings = await page.evaluate(() => document.activeElement?.closest(".dash-settings-set") !== null && document.activeElement !== document.body);
    if (!inSettings) continue;
    fields++;
    await expect.poll(() => page.evaluate(() => Math.round(document.querySelector(".dash-save-box")!.getBoundingClientRect().top - document.activeElement!.getBoundingClientRect().bottom)),
      { message: `field ${step} is clear of the bar` }).toBeGreaterThanOrEqual(8);
  }
  expect(fields).toBeGreaterThan(4);
});

test("unsaved settings hold a press back: nothing moves, the bar turns red and says what to do, and after Reset it all works", async ({ page }) => {
  await watchBar(page);
  await open(page, "", "bot_mochi", "looks");
  const manage = page.getByRole("tab", { name: "Manage" });
  await manage.click();
  const enabled = page.getByRole("switch").first();
  const was = await enabled.isChecked();
  await enabled.click();
  const box = page.locator(".dash-save-box");
  await expect(box).toBeVisible();
  /** The bar's box is the red of a destructive button just now. */
  const red = () => box.evaluate(el => {
    const probe = el.appendChild(document.createElement("i"));
    probe.style.backgroundColor = "var(--destructive)";
    const want = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return getComputedStyle(el).backgroundColor === want;
  });
  const said = page.getByRole("alert").filter({ hasText: "Save or reset your changes first." });
  await expect(said).toHaveCount(0);
  expect(await red()).toBe(false);

  // Another page: the press does not happen. The page, its tab and the change stay, and the bar asks for attention:
  // it says what to do, red as it says it, and shakes.
  await inList(page, "Tickets").click();
  await expect(said).toHaveCount(1);
  expect(await asks(page)).toEqual([true]);
  expect(await shakes(page)).toBe(1);
  await expect(inList(page, "Leaderboard")).toHaveAttribute("aria-current", "page");
  await expect(page).not.toHaveURL(/[?&]page=tickets/);
  await expect(manage).toHaveAttribute("aria-selected", "true");
  await expect(enabled).toBeChecked({ checked: !was });
  // The red holds for a moment and goes by itself.
  await expect(box).not.toHaveAttribute("data-asked", "");
  await expect.poll(red).toBe(false);

  // Every other press that would take the changed Settings away is held back the same way, and the line is said anew:
  // another tab of the page, another server, and Edit (the way to the chat).
  const heldBack = async (press: () => Promise<void>) => {
    const before = await asks(page);
    await said.evaluate(line => line.setAttribute("data-heard", ""));
    await press();
    await expect(page.locator("[data-heard]")).toHaveCount(0);
    await expect(said).toHaveCount(1);
    expect(await asks(page)).toEqual([...before, true]);
    await expect(enabled).toBeChecked({ checked: !was });
  };
  await heldBack(() => page.getByRole("tab", { name: "This week" }).click());
  await expect(manage).toHaveAttribute("aria-selected", "true");
  await heldBack(async () => {
    await page.getByRole("group", { name: "Server", exact: true }).getByRole("button").click();
    await page.getByRole("menuitemradio", { name: "Cozy Corner" }).click();
  });
  await expect(page).not.toHaveURL(/[?&]server=/);
  await heldBack(() => page.getByRole("button", { name: "Edit", exact: true }).click());
  await expect(page).toHaveURL(/\/bots\/bot_mochi\/dashboard/);
  // One shake for each press held back.
  expect(await shakes(page)).toBe(4);

  // Reset drops the change, and then the same press moves.
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(box).toHaveCount(0);
  await expect(enabled).toBeChecked({ checked: was });
  await inList(page, "Tickets").click();
  await expect(page).toHaveURL(/[?&]page=tickets/);
  await expect(page.getByText("Ban appeal")).toBeVisible();
});

test("unsaved settings on a phone, with reduced motion: the bar still turns red, and nothing is shaken", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await watchBar(page);
  await open(page);
  await page.getByRole("tab", { name: "Manage" }).click();
  await page.getByRole("switch").first().click();
  const box = page.locator(".dash-save-box");
  await expect(box).toBeVisible();
  await page.getByRole("tab", { name: "This week" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Save or reset your changes first." })).toHaveCount(1);
  expect(await asks(page)).toEqual([true]);
  expect(await shakes(page)).toBe(0);
  await expect(page.getByRole("tab", { name: "Manage" })).toHaveAttribute("aria-selected", "true");
});

test("the unsaved bar never cuts its words: where one line has no room, its buttons go under the sentence, packed right", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  /** How the bar is drawn: whether each of its words is whole, where the buttons are, and how tall things are. */
  const drawn = () => page.locator(".dash-save-bar").evaluate(bar => {
    const text = bar.querySelector(".dash-save-text")!, acts = bar.querySelector(".dash-save-acts")!;
    const buttons = [...acts.querySelectorAll("button")];
    return {
      whole: [text, ...buttons].every(piece => piece.scrollWidth <= piece.clientWidth && getComputedStyle(piece).textOverflow !== "ellipsis"),
      under: acts.getBoundingClientRect().top >= text.getBoundingClientRect().bottom - 1,
      fromRight: Math.round(bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight) - acts.getBoundingClientRect().right),
      sentence: Math.round(text.getBoundingClientRect().height),
      buttons: buttons.map(button => Math.round(button.getBoundingClientRect().height)),
      bar: Math.round(bar.getBoundingClientRect().height),
    };
  });
  const change = async () => {
    await page.getByRole("tab", { name: "Manage" }).click();
    await page.getByRole("switch").first().click();
    await expect(page.locator(".dash-save-bar")).toBeVisible();
  };
  // English on a phone: the short words ("Unsaved changes.", "Save") and both buttons share one line, as tall as the
  // buttons.
  await open(page);
  await change();
  await expect(page.getByText("Unsaved changes.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
  expect(await drawn()).toEqual({ whole: true, under: false, fromRight: 0, sentence: 40, buttons: [40, 40], bar: 52 });
  // French, whose words are the longest: no room for one line, so the buttons go under the sentence, packed right, at
  // their own size. The sentence is shorter than the bar and stays on one line.
  await open(page, "&lang=fr");
  await change();
  await expect(page.getByText("Modifications non enregistrées.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Enregistrer", exact: true })).toBeVisible();
  expect(await drawn()).toMatchObject({ whole: true, under: true, fromRight: 0, sentence: 40, buttons: [40, 40] });
});

test("dark mode and keyboard: the controls reach focus and take Enter", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page, "&preview=true");
  await page.getByRole("tab", { name: "Manage" }).focus();
  await page.keyboard.press("Enter");
  const reset = page.getByRole("button", { name: "Reset this week" });
  await reset.focus();
  await expect(reset).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alertdialog")).toBeVisible();
  // The keyboard starts on Go back, with its ring.
  const cancel = page.getByRole("alertdialog").getByRole("button", { name: "Go back" });
  await expect(cancel).toBeFocused();
  expect((await focusRing(cancel))[0]).toBe("solid");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  // Focus is back on the button that opened the window.
  await expect(reset).toBeFocused();
  // "View as" opens from the keyboard, and Enter picks.
  const viewAs = page.getByRole("button", { name: "View as you, the owner", exact: true });
  await viewAs.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "You, the owner" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  // The menu moves its focus a moment after the key, so Enter waits for it.
  await expect(page.getByRole("menuitemradio", { name: "You, as a server admin" })).toBeFocused();
  await page.keyboard.press("Enter");
  const asAdmin = page.getByRole("button", { name: "View as a server admin", exact: true });
  await expect(asAdmin).toBeFocused();
  // Picked from the keyboard, the button shows its ring.
  expect((await focusRing(asAdmin))[0]).toBe("solid");
});
