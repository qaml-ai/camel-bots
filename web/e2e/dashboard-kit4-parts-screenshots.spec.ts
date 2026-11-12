import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Kit 4's display parts (docs/design/pages.md, Kit 4) on the mock's kit 4 pages (`?mockPages=kit4-parts`,
 * api/mock/pages-kit4-parts.ts): Switches (a card of rows, one greyed, in a Table's actions, at a List row's end, in a
 * row's window; one the bot refuses, one that fails, one with done words), rows put in order by hand (a handle on
 * hover, a row lifted with the landing line, the keyboard, a long press on a phone, an order the bot refuses), role
 * pills, markdown in a Text and in cells, tab counts, `<Section columns={4}>`, a Button's words from its row, a wide
 * table's scroll cue and a window's columns. Dark at 1920, 1440, 1100 and 390; French and Japanese at 1440 and 390;
 * the builder chat's dashboard window at 1440, 1100 and 390, in all three. Into SHOTS_DIR as
 * k4p-<shot>-<width>[-<lang>].png.
 * Run with `SHOTS=1 npx playwright test --project=screenshots e2e/dashboard-kit4-parts-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string) => page.screenshot({ path: `${DIR}/${name}.png`, fullPage: false, animations: "disabled" });
const part = (locator: Locator, name: string) => locator.screenshot({ path: `${DIR}/${name}.png`, animations: "disabled" });
/** A viewport tall enough for the whole page, which scrolls inside the dashboard's frame. */
const tall = (width: number) => (width < 600 ? 4200 : width < 1200 ? 2800 : 2400);
const dashboard = (page: string, extra = "") => `/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit4-parts&page=${page}${extra}`;
/** The first column's words, in the order the table shows them now. */
const triggers = (page: Page) => page.locator(".dash-table-wrap.has-grip tbody tr td.dash-pin-end").allInnerTexts();
const toast = (page: Page) => page.locator("[data-sonner-toast]").first();
/** Every toast so far is bottom-centre, in one place (critic 1, item 5). */
const oneToastPlace = async (page: Page) => expect(page.locator('[data-sonner-toaster]:not([data-x-position="center"]) [data-sonner-toast]')).toHaveCount(0);
type Lang = "en" | "fr" | "ja";
const CATALOGS = Object.fromEntries((["fr", "ja"] as const).map(lang => [lang, JSON.parse(readFileSync(new URL(`../src/i18n/${lang}.json`, import.meta.url), "utf8")) as Record<string, string>]));
/** The app's words in `lang`, as the chat says them (its catalogs; the page's own words stay as the bot wrote them). */
const say = (lang: Lang, key: string, values: Record<string, string> = {}) =>
  Object.entries(values).reduce((done, [name, value]) => done.split(`{${name}}`).join(value), lang === "en" ? key : CATALOGS[lang]?.[key] ?? key);
/**
 * The pinned first column's words (probe re-run R3): two lines at most, and never narrower than they are on one line,
 * up to 128px. Each fault as words.
 */
const pinnedFaults = (scope: Page | Locator) => scope.locator(".dash-table td.dash-pin-end .dash-cell-text").evaluateAll(all => all.flatMap(words => {
  const box = words.getBoundingClientRect();
  if (!box.width && !box.height) return [];
  const probe = words.cloneNode(true) as HTMLElement;
  probe.style.cssText = "position: absolute; display: inline-block; width: max-content; max-width: none; min-width: 0; white-space: nowrap; visibility: hidden";
  words.parentElement!.append(probe);
  const line = probe.getBoundingClientRect().width;
  probe.remove();
  const high = parseFloat(getComputedStyle(words).lineHeight) || 20;
  return [
    ...box.width + 1 < Math.min(line, 128) ? [`narrow ${Math.round(box.width)}px: ${words.textContent}`] : [],
    ...box.height > high * 2 + 1 ? [`over two lines: ${words.textContent}`] : [],
  ];
}));
/** Every pill a cut line shows is whole: inside the line, never cut by its edge (critic 1, item 4). */
const noCutPills = async (page: Page) => {
  const cut = await page.locator(".dash-md-shown").evaluateAll(lines => lines.flatMap(line => {
    const edge = line.getBoundingClientRect().right + 0.5;
    return [...line.querySelectorAll(".dash-dcm-mention, .dash-dcm-code")].filter(pill => pill.getBoundingClientRect().right > edge).map(pill => pill.textContent);
  }));
  expect(cut).toEqual([]);
};

for (const width of [1920, 1440, 1100, 390]) {
  test(`kit 4 parts at full size ${width}`, async ({ page }) => {
    test.setTimeout(240_000);
    const height = width < 600 ? 844 : 900;
    await page.setViewportSize({ width, height });

    // The Auto-replies page as it opens: four bars across, a card of switches, tabs with counts, the replies table.
    await page.goto(dashboard("kit4-replies"));
    // The first page a worker opens waits for the app's code, and four workers start at once.
    await expect(page.getByRole("switch", { name: "Reply in threads" })).toBeChecked({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Move !rules" })).toBeAttached();
    await shot(page, `k4p-01-replies-top-${width}`);
    expect(await pinnedFaults(page)).toEqual([]);
    // Tile labels are never cut: three short tiles go three across only while their labels fit (probe re-run).
    const cut = await page.locator(".dash-stat-label").evaluateAll(labels => labels.filter(label => label.scrollHeight > label.clientHeight + 1).map(label => label.textContent));
    expect(cut).toEqual([]);
    await page.setViewportSize({ width, height: tall(width) });
    await page.waitForTimeout(200);
    await shot(page, `k4p-02-replies-whole-${width}`);
    await part(page.locator(".dash-cols-4"), `k4p-20-columns4-${width}`);
    const features = page.locator(".dash-card").filter({ hasText: "How replies work" });
    await part(features, `k4p-21-switches-${width}`);
    await part(page.locator(".dash-tabs-list"), `k4p-22-tab-counts-${width}`);
    // The badge after the tab's title: 3, 99+, none at 0, none when its data failed.
    await expect(page.getByRole("tab", { name: "Roles 3" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Reports 99+" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Replies", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Log", exact: true })).toBeVisible();

    // A switch flips at once and stays; a greyed one takes no press.
    await page.getByRole("switch", { name: "Answer edited messages" }).click();
    await expect(page.getByRole("switch", { name: "Answer edited messages" })).toBeChecked();
    await expect(page.getByRole("switch", { name: "Match close spellings" })).toBeDisabled();
    await part(features, `k4p-23-switches-pressed-${width}`);

    // The replies table: markdown and role cells, a switch in each row, a handle seen on hover.
    const replies = page.locator(".dash-card").filter({ has: page.locator(".dash-table-wrap.has-grip") });
    await replies.locator("tbody tr").nth(1).hover();
    await part(replies, `k4p-24-replies-hover-${width}`);
    await page.getByRole("switch", { name: "how do i get roles" }).click();
    await expect(page.getByRole("switch", { name: "how do i get roles" })).toBeChecked();
    // With room, a markdown cell is cut only at its column's edge (critic 2): the cap is off or the column's own width.
    if (width >= 1440) {
      const cap = await replies.locator(".dash-table-wrap").evaluate(wrap => getComputedStyle(wrap).getPropertyValue("--dash-md-max").trim());
      expect(cap === "none" || parseFloat(cap) > 240).toBe(true);
    }

    // The keyboard: Space picks !rules up, two downs move it, Space drops it, saved once.
    await page.getByRole("button", { name: "Move !rules" }).focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("button", { name: "Move !rules" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Move !rules" })).toBeFocused();
    await part(replies, `k4p-25-replies-held-${width}`);
    await page.keyboard.press("Space");
    await expect.poll(() => triggers(page)).toEqual(["!ip", "how do i get roles", "!rules", "!apply", "!help"]);
    await expect(page.locator("p.sr-only[aria-live=assertive]").first()).toHaveText(/Dropped !rules\./);
    // Escape puts a held row back.
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Escape");
    await expect.poll(() => triggers(page)).toEqual(["!ip", "how do i get roles", "!rules", "!apply", "!help"]);

    // A mouse: !help dragged to the top. Mid-drag the row is lifted and the blurple line shows where it lands.
    const grip = page.getByRole("button", { name: "Move !help" });
    await replies.locator("tbody tr").last().hover();
    const from = (await grip.boundingBox())!;
    const top = (await replies.locator("tbody tr").first().boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2, from.y - 10, { steps: 4 });
    await page.mouse.move(from.x + from.width / 2, top.y + 6, { steps: 8 });
    await expect(page.locator(".dash-drop-line")).toBeVisible();
    // A solid copy follows the pointer, the line drawn over it; the row stays in its slot, faded. The handle a key moved
    // before lets the focus go: no ring on a row that isn't moving.
    await expect(replies.locator("table.dash-drag-copy")).toBeVisible();
    await expect(page.getByRole("button", { name: "Move !rules" })).not.toBeFocused();
    const layers = await replies.evaluate(card => {
      const line = card.querySelector(".dash-drop-line"), copy = card.querySelector(".dash-drag-copy");
      return line && copy ? { line: Number(getComputedStyle(line).zIndex), copy: Number(getComputedStyle(copy).zIndex), opacity: getComputedStyle(copy).opacity } : null;
    });
    expect(layers && layers.line > layers.copy && layers.opacity === "1").toBe(true);
    await expect(replies.locator("tbody tr[data-drag-ghost]")).toHaveCount(1);
    await page.waitForTimeout(100);
    await part(replies, `k4p-26-replies-dragging-${width}`);
    await page.mouse.up();
    await expect(replies.locator(".dash-drag-copy")).toHaveCount(0);
    await expect.poll(() => triggers(page)).toEqual(["!help", "!ip", "how do i get roles", "!rules", "!apply"]);
    await part(replies, `k4p-27-replies-dropped-${width}`);

    // A row that leaves the page mid-drag (its tab closed by the keyboard) ends the drag cleanly: no copy, no line, no
    // grabbing cursor left on the page, and nothing moved (code review finding 8).
    const ip = (await page.getByRole("button", { name: "Move !ip" }).boundingBox())!;
    await page.mouse.move(ip.x + ip.width / 2, ip.y + ip.height / 2);
    await page.mouse.down();
    await page.mouse.move(ip.x + ip.width / 2, ip.y + 40, { steps: 4 });
    await expect(page.locator(".dash-drag-copy")).toBeVisible();
    await expect(page.locator("html")).toHaveClass(/dash-dragging/);
    await page.getByRole("tab", { name: "Replies", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name: /Roles/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".dash-drag-copy, .dash-drop-line, [data-drag-ghost]")).toHaveCount(0);
    await expect(page.locator("html")).not.toHaveClass(/dash-dragging/);
    await page.mouse.up();
    await page.getByRole("tab", { name: "Replies", exact: true }).click();
    await expect.poll(() => triggers(page)).toEqual(["!help", "!ip", "how do i get roles", "!rules", "!apply"]);

    // A row's window: tiles three across and facts two across in its 550px, markdown, a role, two switches.
    await page.setViewportSize({ width, height });
    await page.getByRole("button", { name: "!ip", exact: true }).click();
    const window = page.getByRole("dialog", { name: "Auto-reply" });
    await expect(window.getByRole("switch", { name: "On", exact: true })).toBeChecked();
    await page.waitForTimeout(300);
    // Its three short tiles sit three across, a phone's window too.
    const tiles = window.locator(".dash-stats-3[data-short] > .dash-stat");
    await expect(tiles).toHaveCount(3);
    const tops = await tiles.evaluateAll(list => list.map(tile => Math.round(tile.getBoundingClientRect().top)));
    expect(new Set(tops).size).toBe(1);
    await shot(page, `k4p-03-reply-window-${width}`);
    // A list put in order inside the window: Escape mid-drag puts the row back and the window stays (code review
    // finding 7); a drop saves the new order with the window's reply (`reorderArgs`).
    const words = () => window.locator(".dash-list.has-grip .dash-item p").allInnerTexts();
    await expect.poll(words).toEqual(["server ip", "what is the ip", "how do i join"]);
    const wordGrip = window.getByRole("button", { name: "Move server ip" });
    await wordGrip.scrollIntoViewIfNeeded();
    const word = (await wordGrip.boundingBox())!;
    const lastWord = (await window.locator(".dash-list.has-grip .dash-item").last().boundingBox())!;
    await page.mouse.move(word.x + word.width / 2, word.y + word.height / 2);
    await page.mouse.down();
    await page.mouse.move(word.x + word.width / 2, lastWord.y + lastWord.height - 4, { steps: 8 });
    await expect(window.locator(".dash-drag-copy")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(window).toBeVisible();
    await expect(window.locator(".dash-drag-copy, .dash-drop-line")).toHaveCount(0);
    await page.mouse.up();
    await expect.poll(words).toEqual(["server ip", "what is the ip", "how do i join"]);
    await page.mouse.move(word.x + word.width / 2, word.y + word.height / 2);
    await page.mouse.down();
    await page.mouse.move(word.x + word.width / 2, lastWord.y + lastWord.height + 20, { steps: 8 });
    await part(window, `k4p-19-window-list-dragging-${width}`);
    await page.mouse.up();
    await expect.poll(words).toEqual(["what is the ip", "how do i join", "server ip"]);
    await window.getByRole("switch", { name: "Delete the message that set it off" }).click();
    await expect(window.getByRole("switch", { name: "Delete the message that set it off" })).not.toBeChecked();
    await window.getByRole("switch", { name: "On", exact: true }).click();
    await expect(window.getByRole("switch", { name: "On", exact: true })).not.toBeChecked();
    await page.waitForTimeout(200);
    await shot(page, `k4p-04-reply-window-switched-${width}`);
    await page.keyboard.press("Escape");
    await expect(window).toBeHidden();

    // The Roles tab: role pills in order by hand, a switch at each row's end; Alt and an arrow move one at once.
    await page.setViewportSize({ width, height: tall(width) });
    await page.getByRole("tab", { name: /Roles/ }).click();
    const roles = page.locator(".dash-card").filter({ has: page.locator(".dash-list.has-grip") });
    await expect(roles.getByRole("button", { name: "Move @Artists" })).toBeAttached();
    await part(roles, `k4p-28-roles-${width}`);
    await roles.getByRole("button", { name: "Move @Gamers" }).focus();
    await page.keyboard.press("Alt+ArrowUp");
    await expect(roles.locator(".dash-item").nth(1)).toContainText("Gamers");
    await expect(roles.getByRole("button", { name: "Move @Gamers" })).toBeFocused();
    // The deleted role's switch: the bot says no, the switch goes back, the words in the toast.
    await roles.getByRole("switch", { name: "Old role" }).click();
    await expect(toast(page)).toContainText("That role was deleted in Discord.");
    await expect(roles.getByRole("switch", { name: "Old role" })).not.toBeChecked();
    await oneToastPlace(page);
    // A role's mention as the row's name is a title's size.
    expect(await roles.locator(".dash-item .dash-row > p:first-child").first().evaluate(el => getComputedStyle(el).fontSize)).toBe("16px");
    await part(roles, `k4p-29-roles-moved-${width}`);
    await page.setViewportSize({ width, height });
    await shot(page, `k4p-05-roles-refused-${width}`);
    // Its toast gone (the pointer away, so it doesn't wait), so the Reports pictures show only their own.
    await page.mouse.move(1, 1);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });

    // The Reports tab: markdown in cells on one line, and a table too wide for its card says so.
    await page.getByRole("tab", { name: /Reports/ }).click();
    const reports = page.locator(".dash-tab-panel .dash-card").first();
    await expect(reports.locator(".dash-cell-md").first()).toBeVisible();
    await noCutPills(page);
    await part(reports, `k4p-30-reports-${width}`);
    // An automod log as the probe's: its words wrap before it scrolls (probe re-run R1), and its Rule filter's
    // choices come from the answer (spec 5).
    const log = page.locator(".dash-stack, .dash-card").filter({ has: page.getByRole("heading", { name: "What it did" }) }).last();
    await expect(log.locator("tbody tr").first()).toBeVisible();
    const logFits = await log.locator(".dash-table-wrap").evaluate(wrap => wrap.scrollWidth <= wrap.clientWidth + 1);
    if (width >= 1440) expect(logFits).toBe(true);
    // Tight (probe re-run R2): a column that doesn't wrap is as wide as what it holds, and the rest goes to the words,
    // none of them broken inside a word.
    if (width >= 1440) {
      const columns = await log.locator(".dash-table-wrap").evaluate(wrap => {
        const ths = [...wrap.querySelectorAll<HTMLElement>(":scope > table > thead th")];
        const rows = [...wrap.querySelectorAll<HTMLTableRowElement>(":scope > table > tbody > tr")];
        const slack = ths.flatMap((th, at) => {
          if (th.matches(".dash-text-col, .dash-md-col")) return [];
          const cells = rows.map(row => row.cells[at]).filter((cell): cell is HTMLTableCellElement => !!cell);
          const style = getComputedStyle(cells[0] ?? th);
          const held = Math.max(...cells.map(cell => cell.firstElementChild?.getBoundingClientRect().width ?? 0));
          return [Math.round(th.getBoundingClientRect().width - held - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight))];
        });
        const broken = [...wrap.querySelectorAll<HTMLElement>("td.dash-text-col .dash-cell-text")].filter(words => {
          const probe = words.cloneNode(true) as HTMLElement;
          probe.style.cssText = "position: absolute; width: min-content; max-width: none; overflow-wrap: normal; visibility: hidden";
          words.parentElement!.append(probe);
          const least = probe.getBoundingClientRect().width;
          probe.remove();
          return least > words.getBoundingClientRect().width + 1;
        }).map(words => words.textContent);
        return { slack, broken };
      });
      expect(columns.slack.every(px => px <= 1)).toBe(true);
      expect(columns.broken).toEqual([]);
    }
    await log.evaluate(card => card.scrollIntoView({ block: "start" }));
    await part(log, `k4p-34-log-${width}`);
    await log.getByRole("combobox", { name: "Rule" }).click();
    await page.getByRole("option", { name: "Links", exact: true }).click();
    await expect(log.locator("tbody tr").first()).toContainText("Links");
    await expect(log.getByRole("combobox", { name: /Rule: Links/ })).toBeVisible();
    await part(log, `k4p-35-log-filtered-${width}`);
    // The Log tab: a Text of markdown with commands, `</name>` too.
    await page.getByRole("tab", { name: "Log", exact: true }).click();
    await part(page.getByRole("tabpanel", { name: "Log" }), `k4p-31-log-markdown-${width}`);

    // The Announcements page: a Button's words from its row, switches that are refused, fail and say what they did.
    await page.goto(dashboard("kit4-posts"));
    await page.setViewportSize({ width, height: tall(width) });
    await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    // Channels as Discord's mentions, by name; one the bot can't see as No Access (format="channel").
    await expect(page.locator("p", { hasText: "Posts go to" }).locator(".dash-dcm-mention")).toHaveText("announcements");
    await expect(page.locator(".dash-card").filter({ hasText: "History" }).locator(".dash-dcm-mention.is-locked")).toHaveCount(1);
    // Tables that fit their box at 1440 don't scroll.
    if (width >= 1440) for (const wrap of await page.locator(".dash-table-wrap").all()) expect(await wrap.evaluate(box => box.scrollWidth <= box.clientWidth + 1)).toBe(true);
    // A card with a thumbnail and a big picture keeps its words' column (probe re-run, welcome), and the page doesn't
    // scroll sideways.
    const card = page.locator(".dash-dcm-embed").first();
    await expect(card.locator(".dash-dcm-embed-desc")).toBeVisible();
    expect((await card.locator(".dash-dcm-embed-desc").boundingBox())!.width).toBeGreaterThan(width < 600 ? 150 : 250);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= globalThis.innerWidth)).toBe(true);
    await part(page.locator(".dash-dcm").first(), `k4p-36-card-${width}`);
    // The first column's words: two lines at most, never squeezed; the long one cut with "…" where its column is
    // narrow (a tight table at 1440 and up gives it room for two lines), whole on hover.
    expect(await pinnedFaults(page)).toEqual([]);
    const longName = page.locator(".dash-card").filter({ hasText: "History" }).locator("td.dash-pin-end .dash-cell-text").last();
    const longCut = await longName.evaluate(words => words.scrollHeight > words.clientHeight + 1);
    if (width <= 1100) expect(longCut).toBe(true);
    if (longCut) {
      await longName.hover();
      await expect(page.getByRole("tooltip")).toContainText("every fix since March");
      await page.mouse.move(1, 1);
    }
    await page.waitForTimeout(200);
    await shot(page, `k4p-06-posts-whole-${width}`);
    await page.setViewportSize({ width, height });
    await page.getByRole("button", { name: "Pause", exact: true }).first().click();
    await expect(toast(page)).toContainText("Paused Weekly game night.");
    await expect(page.getByRole("button", { name: "Resume", exact: true })).toHaveCount(2);
    await shot(page, `k4p-07-posts-paused-${width}`);
    await page.getByRole("switch", { name: "Post in a thread" }).click();
    await expect(page.getByText("Give it Create Public Threads there first.")).toBeVisible();
    await expect(page.getByRole("switch", { name: "Post in a thread" })).not.toBeChecked();
    await shot(page, `k4p-08-switch-refused-${width}`);
    await page.getByRole("switch", { name: "Ping the role" }).click();
    await expect(page.getByText("Couldn't do that. Try again.").first()).toBeVisible();
    await expect(page.getByRole("switch", { name: "Ping the role" })).toBeChecked();
    await shot(page, `k4p-09-switch-failed-${width}`);
    await page.getByRole("switch", { name: "Show a preview first" }).click();
    await expect(page.getByText("Previews are on. You'll see each post first.")).toBeVisible();
    await expect(page.getByRole("switch", { name: "Show a preview first" })).toBeChecked();
    await shot(page, `k4p-10-switch-done-${width}`);

    // Rows that start with a person, put in order by hand, mid-drag.
    const staff = page.locator(".dash-card").filter({ hasText: "Who posts first" });
    await staff.evaluate(card => card.scrollIntoView({ block: "center" }));
    await oneToastPlace(page);
    await staff.locator(".dash-item").first().hover();
    await part(staff, `k4p-32-staff-hover-${width}`);
    // Mika taken down past ada: the line between ada and rowan.
    const mika = (await staff.getByRole("button", { name: "Move Mika" }).boundingBox())!;
    const last = (await staff.locator(".dash-item").last().boundingBox())!;
    await page.mouse.move(mika.x + mika.width / 2, mika.y + mika.height / 2);
    await page.mouse.down();
    await page.mouse.move(mika.x + mika.width / 2, last.y + 8, { steps: 10 });
    await expect(page.locator(".dash-drop-line")).toBeVisible();
    await expect(staff.locator("li.dash-drag-copy")).toBeVisible();
    await expect(staff.locator("li.dash-item[data-drag-ghost]")).toHaveCount(1);
    await page.waitForTimeout(100);
    await part(staff, `k4p-33-staff-dragging-${width}`);
    await page.mouse.up();
    await expect(staff.locator(".dash-item").nth(1)).toContainText("Mika");
    // An order the bot refuses: the rows go back, with its words.
    const steps = page.locator(".dash-card").filter({ hasText: "Steps of a post" });
    await steps.getByRole("button", { name: "Move Ping @Events" }).focus();
    await page.keyboard.press("Alt+ArrowDown");
    await expect(page.getByText("The ping has to stay first. Move the other steps.")).toBeVisible();
    await expect(steps.locator(".dash-item").first()).toContainText("Ping");
    await shot(page, `k4p-11-order-refused-${width}`);
  });
}

for (const [lang, width] of [["fr", 1440], ["ja", 1440], ["fr", 390], ["ja", 390]] as const) {
  test(`kit 4 parts in ${lang} ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: tall(width) });
    await page.goto(dashboard("kit4-replies", `&lang=${lang}`));
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await expect(page.locator(".dash-grip").first()).toBeAttached();
    await page.waitForTimeout(200);
    await shot(page, `k4p-12-replies-${width}-${lang}`);
    expect(await pinnedFaults(page)).toEqual([]);
    await page.getByRole("tab").nth(2).click();
    await expect(page.locator(".dash-cell-md").first()).toBeVisible();
    await shot(page, `k4p-13-reports-${width}-${lang}`);
    await page.goto(dashboard("kit4-posts", `&lang=${lang}`));
    await expect(page.locator(".dash-switch").first()).toBeAttached();
    await page.waitForTimeout(200);
    await shot(page, `k4p-14-posts-${width}-${lang}`);
    expect(await pinnedFaults(page)).toEqual([]);
  });
}

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  test("kit 4 parts with a finger 390", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(dashboard("kit4-replies"));
    const replies = page.locator(".dash-card").filter({ has: page.locator(".dash-table-wrap.has-grip") });
    await expect(page.getByRole("button", { name: "Move !help" })).toBeVisible();
    await replies.evaluate(card => card.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(200);
    // Handles show without a pointer over them, 40px tall for a finger.
    await shot(page, `k4p-15-phone-handles-390`);
    // A long press on the handle lifts the row; moving the finger then drags it, and the page does not scroll.
    const grip = (await page.getByRole("button", { name: "Move !help" }).boundingBox())!;
    const first = (await replies.locator("tbody tr").first().boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", y: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: grip.x + grip.width / 2, y }] });
    const scrolled = await page.evaluate(() => document.querySelector(".dash-body")?.scrollTop ?? window.scrollY);
    await touch("touchStart", grip.y + grip.height / 2);
    await page.waitForTimeout(500);
    for (let y = grip.y + grip.height / 2; y > first.y + 4; y -= 12) await touch("touchMove", y);
    await touch("touchMove", first.y + 4);
    await expect(page.locator(".dash-drop-line")).toBeVisible();
    await shot(page, `k4p-16-phone-dragging-390`);
    expect(await page.evaluate(() => document.querySelector(".dash-body")?.scrollTop ?? window.scrollY)).toBe(scrolled);
    await touch("touchEnd", first.y + 4);
    await expect.poll(() => triggers(page)).toEqual(["!help", "!rules", "!ip", "how do i get roles", "!apply"]);
    await shot(page, `k4p-17-phone-dropped-390`);
    // A quick swipe that starts on a handle lifts nothing.
    await touch("touchStart", grip.y + grip.height / 2);
    await touch("touchMove", grip.y + grip.height / 2 - 40);
    await touch("touchEnd", grip.y + grip.height / 2 - 40);
    await expect(page.locator(".dash-drop-line")).toHaveCount(0);
    // The Reports tab scrolls sideways: its bar shows, and its edge fades.
    await page.getByRole("tab", { name: /Reports/ }).click();
    await page.locator(".dash-tab-panel .dash-table-wrap").first().evaluate(table => table.scrollIntoView({ block: "center" }));
    await expect(page.locator(".dash-tab-panel .dash-table-wrap[data-more]").first()).toBeAttached();
    await shot(page, `k4p-18-phone-reports-390`);
  });
});


for (const lang of ["en", "fr", "ja"] as const) for (const width of [1440, 1100, 390]) {
  test(`kit 4 parts in the builder chat's dashboard window ${lang} ${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    const mobile = width < 600, name = (shotName: string) => (lang === "en" ? shotName : `${shotName}-${lang}`);
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });
    await page.goto(`/?mock=seeded&fast&mockPages=kit4-parts${lang === "en" ? "" : `&lang=${lang}`}`);
    await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
    await page.getByRole("combobox", { name: say(lang, "Message camel-builder") }).fill("@mochi ");
    if (mobile) await page.getByRole("button", { name: say(lang, "Try {value1} in its test channel", { value1: "mochi" }) }).click();
    const mochi = page.getByRole("region", { name: new RegExp(`^(${[say(lang, "{bot}'s dashboard", { bot: "mochi" }), say(lang, "{value1}'s test channel", { value1: "mochi" })].map(words => words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`) });
    await expect(mochi).toBeVisible();
    await mochi.getByRole("navigation", { name: say(lang, "Preview") }).getByRole("button", { name: new RegExp(`^${say(lang, "Dashboard")}`) }).click();
    const pages = mochi.getByRole("navigation", { name: say(lang, "Pages") });
    await pages.getByRole("button", { name: /Auto-replies/ }).click();
    await expect(mochi.getByRole("switch", { name: "Reply in threads" })).toBeVisible();
    await shot(page, name(`k4p-40-window-replies-${width}`));
    // The replies table in the narrow window: it scrolls sideways and says so.
    await mochi.locator(".dash-table-wrap.has-grip").evaluate(table => table.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(200);
    // With 480px of room the switches' column is pinned at the right edge, whole and in sight.
    if (!mobile) {
      const wrap = (await mochi.locator(".dash-table-wrap.has-grip").boundingBox())!;
      const toggle = (await mochi.getByRole("switch", { name: "!rules" }).boundingBox())!;
      expect(toggle.x + toggle.width).toBeLessThanOrEqual(wrap.x + wrap.width);
    }
    await noCutPills(page);
    // Its first column keeps its words' width (up to 128px) and two lines; the middle columns scroll instead (R3).
    expect(await pinnedFaults(mochi)).toEqual([]);
    await shot(page, name(`k4p-41-window-table-${width}`));
    await mochi.locator(".dash-table-wrap.has-grip").evaluate(table => { table.scrollLeft = table.scrollWidth; });
    await page.waitForTimeout(200);
    await shot(page, name(`k4p-42-window-table-scrolled-${width}`));
    await mochi.getByRole("tab", { name: /Reports/ }).click();
    await page.waitForTimeout(200);
    await shot(page, name(`k4p-43-window-reports-${width}`));
    expect(await pinnedFaults(mochi)).toEqual([]);
    // A table whose first column is a person: the automod log, its names whole beside their pictures.
    const log = mochi.locator(".dash-stack, .dash-card").filter({ has: page.getByRole("heading", { name: "What it did" }) }).last();
    await log.evaluate(card => card.scrollIntoView({ block: "start" }));
    await expect(log.locator("td.dash-pin-end .dash-person-name").first()).toHaveText("xXsniperXx");
    expect(await log.locator("td.dash-pin-end .dash-person-name").evaluateAll(names => names.filter(one => one.scrollWidth > one.clientWidth).map(one => one.textContent))).toEqual([]);
    await page.waitForTimeout(200);
    await shot(page, name(`k4p-46-window-log-${width}`));
    await mochi.getByRole("tab", { name: /Roles/ }).click();
    await page.waitForTimeout(200);
    await shot(page, name(`k4p-44-window-roles-${width}`));
    await pages.getByRole("button", { name: /Announcements/ }).click();
    await expect(mochi.getByRole("switch", { name: "Post in a thread" })).toBeVisible();
    expect(await pinnedFaults(mochi)).toEqual([]);
    await shot(page, name(`k4p-45-window-posts-${width}`));
  });
}
