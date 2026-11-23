import { inflateSync } from "node:zlib";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Kit 2's look, by measure (the critics' round two): what a picture of a dashboard page or window would show, read
 * from the laid-out boxes, and from the pixels where only they can tell. Each test names the board or rule it holds to.
 */

const moderation = async (page: Page, width = 1440, height = 1000) => {
  await page.setViewportSize({ width, height });
  await page.goto("/bots/bot_mochi/dashboard?page=moderation&mock=seeded&fast&mockPages=kit2");
  await expect(page.getByRole("heading", { name: "Moderation", level: 2 })).toBeVisible();
};
const fixture = async (page: Page, id: string, width = 1440, height = 1000) => {
  await page.setViewportSize({ width, height });
  await page.goto(`/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=fixtures&page=${id}`);
  await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible();
};
/** Its opening zoom done, so its boxes are where they stay. */
const still = (of: Locator) => of.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(one => one.finished.catch(() => null)))).then(() => undefined);
const rect = (of: Locator) => of.evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; });
/** Where an element's words end on the screen (its text, not its box). */
const wordsRight = (of: Locator) => of.evaluate(el => {
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let right = -Infinity;
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const box of range.getClientRects()) right = Math.max(right, box.right);
  }
  return right;
});
const middle = (box: { top: number; bottom: number }) => (box.top + box.bottom) / 2;

/** The member window: mika's record, from People. */
async function mikasRecord(page: Page) {
  await page.getByRole("tab", { name: "People" }).click();
  await page.getByRole("tabpanel", { name: "People" }).getByRole("button", { name: "mika", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Member" });
  await expect(record.getByRole("button", { name: "Warn", exact: true })).toBeVisible();
  await still(record);
  return record;
}
/** tov's appealed removal (case 1225): a message, five facts and an appeal. */
async function tovsCase(page: Page) {
  await page.getByRole("tab", { name: "Appeals" }).click();
  await page.getByRole("tabpanel", { name: "Appeals" }).getByRole("listitem").filter({ hasText: "tov" }).locator(".dash-open").first().click();
  const window = page.getByRole("dialog", { name: "Case" });
  await expect(window).toContainText("Case 1225");
  await expect(window.locator(".dash-fact")).toHaveCount(4);
  await expect(window.getByText("What happened?")).toBeVisible();
  await still(window);
  return window;
}

/** A PNG's pixels (Playwright's pictures: 8 bits, RGB or RGBA, no interlace). */
function pixels(png: Buffer) {
  let at = 8, width = 0, height = 0, kind = 0;
  const data: Buffer[] = [];
  while (at < png.length) {
    const size = png.readUInt32BE(at), type = png.toString("ascii", at + 4, at + 8), body = png.subarray(at + 8, at + 8 + size);
    if (type === "IHDR") { width = body.readUInt32BE(0); height = body.readUInt32BE(4); kind = body[9]!; }
    if (type === "IDAT") data.push(body);
    at += 12 + size;
  }
  const raw = inflateSync(Buffer.concat(data)), step = kind === 6 ? 4 : 3, stride = width * step, out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const a = x >= step ? out[y * stride + x - step]! : 0, b = y ? out[(y - 1) * stride + x]! : 0, c = x >= step && y ? out[(y - 1) * stride + x - step]! : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const guess = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0;
      out[y * stride + x] = (raw[y * (stride + 1) + 1 + x]! + guess) & 255;
    }
  }
  return { height, at: (x: number, y: number) => [out[y * stride + x * step]!, out[y * stride + x * step + 1]!, out[y * stride + x * step + 2]!] };
}
/** One column of screen pixels, from `top` down. */
async function column(page: Page, x: number, top: number, rows: number) {
  const shot = pixels(await page.screenshot({ clip: { x, y: top, width: 1, height: rows }, animations: "disabled" }));
  return Array.from({ length: shot.height }, (_, y) => shot.at(0, y));
}
const rgb = (css: string) => (css.match(/\d+/g) ?? []).slice(0, 3).map(Number);
/** A line drawn sharp: one row of its full colour (not two of half strength). */
const sharp = (rows: number[][], colour: number[]) => rows.filter(px => px.every((v, k) => Math.abs(v - colour[k]!) <= 2)).length;

test("a Tag on its own on a page is as wide as its words, not stretched to 160px", async ({ page }) => {
  await fixture(page, "tag");
  const lone = page.locator(".dash-page > .dash-tag");
  await expect(lone).toHaveCount(3);
  await expect(lone).toHaveText(["3 waiting", "Beta", "Plain"]);
  for (const tag of await lone.all()) {
    // Its 8px padding after the words, and no empty pill.
    expect((await rect(tag)).right - (await wordsRight(tag))).toBeCloseTo(8, 0);
  }
});

// Kit 3 round 1 (critic M4): a table scrolls sideways rather than cut anything, so a tag in it is never cut with "…".
test("a table's tag is whole: its column is at least its widest tag and the cell's 16px sides", async ({ page }) => {
  await fixture(page, "columns");
  const head = page.locator("th.dash-tag-col");
  await expect(head).toHaveText("Status");
  const tags = page.locator("td.dash-tag-col .dash-tag");
  await expect(tags.first()).toBeVisible();
  let widest = 0;
  for (const tag of await tags.all()) {
    expect(await tag.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    widest = Math.max(widest, (await rect(tag)).width);
  }
  // A table as wide as its card shares the room it doesn't need among its columns, so the column may be wider.
  expect(Math.round((await rect(head)).width)).toBeGreaterThanOrEqual(Math.round(widest + 32));
});

test("on a phone a table stays a table: it scrolls sideways at its own sizes, its first column pinned and marked", async ({ page }) => {
  await fixture(page, "columns", 390, 844);
  const wrap = page.locator(".dash-table-wrap").first();
  const first = page.locator("tbody tr").first().locator("td").first();
  await expect(page.getByRole("columnheader", { name: "Status" })).toBeVisible();
  await expect(first).toBeVisible();
  // Wider than its card, so it scrolls; nothing squeezed or cut: every tag whole, the row 48px. Its right edge fades
  // while more is off to the right.
  const sizes = await wrap.evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(sizes.scroll).toBeGreaterThan(sizes.client);
  for (const tag of await page.locator("td.dash-tag-col .dash-tag").all()) expect(await tag.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(Math.round((await rect(first)).height)).toBe(48);
  await expect(wrap).not.toHaveAttribute("data-scrolled");
  await expect(wrap).toHaveAttribute("data-more", "");
  const before = await rect(first);
  await wrap.evaluate(el => { el.scrollLeft = 160; });
  await expect(wrap).toHaveAttribute("data-scrolled", "");
  expect((await rect(first)).left).toBeCloseTo(before.left, 0);
  expect((await rect(page.locator("td.dash-tag-col").first())).left).toBeLessThan(before.right);
  await wrap.evaluate(el => { el.scrollLeft = 0; });
  await expect(wrap).not.toHaveAttribute("data-scrolled");
});

test("a fact holding a long tag is as wide as the cut tag: no hole after it, and two facts a line on a phone", async ({ page }) => {
  await fixture(page, "section-fact");
  const facts = page.locator(".dash-fact");
  await expect(facts).toHaveCount(4);
  const status = facts.filter({ has: page.locator(".dash-tag") });
  await expect(status.locator(".dash-tag")).toHaveText("Timed out for 58 more minutes.");
  const tag = await rect(status.locator(".dash-tag"));
  expect(tag.width).toBe(160);
  expect((await rect(status)).width).toBe(160);
  // The next fact 16px after the tag.
  expect((await rect(facts.nth(2))).left - tag.right).toBe(16);

  await fixture(page, "section-fact", 390, 844);
  await expect(facts).toHaveCount(4);
  const tops = await Promise.all((await facts.all()).map(async fact => Math.round((await rect(fact)).top)));
  expect(tops[0]).toBe(tops[1]);
  expect(tops[2]).toBe(tops[3]);
  expect(tops[2]).toBeGreaterThan(tops[0]!);
});

test("People's heading row is 36px, as the board's, and so is its loading stand-in's; another table keeps its 32px", async ({ page }) => {
  await page.clock.install();
  await moderation(page);
  // A slow server: the clock held, so the mock's answer (a timer) waits and the stand-in shows.
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);
  await page.getByRole("tab", { name: "People" }).click();
  await page.clock.runFor(10);
  const stand = page.getByRole("tabpanel", { name: "People" }).locator(".dash-table-loading .dash-skel-head");
  await expect(stand).toBeVisible();
  expect(Math.round((await rect(stand)).height)).toBe(36);
  await page.clock.resume();
  const people = page.getByRole("tabpanel", { name: "People" }).locator("table.is-people");
  await expect(people.getByRole("columnheader", { name: "Member" })).toBeVisible();
  // A heading row's box takes one of its 1px lines with it: 36px between the lines here (Mod-People: y 281 and 318).
  expect(Math.round((await rect(people.locator("thead tr"))).height)).toBe(37);
  // Another table's: 32px between them. A table's borders are drawn on its cells, each whole (separate borders, so a
  // pinned column keeps its lines as the rest scroll): the line under this heading row is the first row's own top line,
  // so the heading row's box is the 32px alone. (Collapsed borders used to put half that line in it: 33px.)
  await fixture(page, "columns");
  expect(Math.round((await rect(page.locator("thead tr"))).height)).toBe(32);
  const line = await page.locator("tbody tr").first().locator("td").first().evaluate(el => getComputedStyle(el).borderTopWidth);
  expect(line).toBe("1px");
});

test("a person with nothing under the name has the name on the picture's middle; with a quote, at its top", async ({ page }) => {
  for (const [width, size] of [[1440, 40], [390, 32]] as const) {
    await fixture(page, "person-time", width, 844);
    const rows = page.locator(".dash-item.dash-msg");
    await expect(rows).toHaveCount(5);
    for (const row of await rows.all()) {
      const picture = await rect(row.locator(".dash-msg-avatar")), name = await rect(row.locator(".dash-msg-name"));
      expect(picture.height).toBe(size);
      expect(Math.abs(middle(name) - middle(picture))).toBeLessThanOrEqual(1);
    }
  }
  // A message keeps the name at the top of the picture, its quote under it.
  await fixture(page, "text-quote");
  const message = page.locator(".dash-item.dash-msg").first();
  await expect(message.locator(".dash-quote")).toBeVisible();
  expect(Math.abs((await rect(message.locator(".dash-msg-name"))).top - (await rect(message.locator(".dash-msg-avatar"))).top)).toBeLessThanOrEqual(1);
});

test("a case's person with no message has the name on the picture's middle", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "History" }).click();
  const history = page.getByRole("tabpanel", { name: "History" });
  await history.getByRole("searchbox").fill("case 1239");
  await expect(history.locator(".dash-open")).toHaveCount(1);
  await history.locator(".dash-open").click();
  const window = page.getByRole("dialog", { name: "Case" });
  await expect(window.locator(".dash-fact")).toHaveCount(2);
  const person = window.locator(".dash-msg.is-block");
  await expect(person.locator(".dash-quote")).toHaveCount(0);
  await still(window);
  const picture = await rect(person.locator(".dash-msg-avatar")), name = await rect(person.locator(".dash-msg-name"));
  expect(Math.abs(middle(name) - middle(picture))).toBeLessThanOrEqual(1);
});

test("a record's tag follows the time 8px after it on a computer, and stays at the right end on a phone", async ({ page }) => {
  await moderation(page);
  let record = await mikasRecord(page);
  let row = record.locator(".dash-item.has-end").filter({ has: page.locator(".dash-row-tags .dash-tag") }).first();
  await expect(row.locator(".dash-tag")).toHaveText("Kept");
  expect((await rect(row.locator(".dash-tag"))).left - (await wordsRight(row.locator(".dash-row-lead")))).toBeCloseTo(8, 0);
  // Its button stays at the row's right, centred on the words.
  expect((await rect(row.locator(".dash-row-end"))).right).toBeCloseTo((await rect(row)).right, 0);

  await moderation(page, 390, 844);
  record = await mikasRecord(page);
  row = record.locator(".dash-item.has-end").filter({ has: page.locator(".dash-row-tags .dash-tag") }).first();
  await expect(row.locator(".dash-tag")).toHaveText("Kept");
  expect((await rect(row.locator(".dash-tag"))).right).toBeCloseTo((await rect(row.locator(".dash-row-first"))).right, 0);
});

test("a window's tile shows its whole value on a phone, and a page's tile too: its number gets smaller, never cut", async ({ page }) => {
  await moderation(page, 390, 844);
  const tile = page.locator(".dash-page .dash-stat-value").first();
  await expect(tile).toHaveCSS("text-overflow", "clip");
  expect(await tile.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole("tab", { name: "People" }).click();
  const people = page.getByRole("tabpanel", { name: "People" });
  await people.getByRole("searchbox").fill("tov");
  await people.getByRole("button", { name: "tov", exact: true }).first().click();
  const record = page.getByRole("dialog", { name: "Member" });
  const next = record.locator(".dash-stat").filter({ hasText: "Next strike" }).locator(".dash-stat-value");
  await expect(next).toHaveText("1 hour timeout");
  await still(record);
  expect(await next.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  // Both tiles of the row are as tall as each other.
  const tiles = record.locator(".dash-stat");
  expect((await rect(tiles.first())).height).toBe((await rect(tiles.last())).height);
});

test("a window of an odd height still draws its edge and its lines one pixel sharp", async ({ page }) => {
  await moderation(page, 1440, 620);
  // Its edge, the line under its head, the line over its footer and its bottom edge, each one pixel.
  const sharpLines = async (window: Locator) => {
    await window.locator(".dash-window-body").hover();
    await page.mouse.wheel(0, 160);
    await expect(window).toHaveClass(/is-scrolled/);
    await page.mouse.move(0, 0);
    await still(window);
    const box = await rect(window);
    // 85% of a 620px screen: 527px, so a window centred by half its size sits on a half pixel.
    expect(Math.round(box.height) % 2).toBe(1);
    const x = Math.round(box.left) + 20;
    const edge = rgb(await window.evaluate(el => getComputedStyle(el).borderTopColor));
    const head = window.locator(".dash-window-head"), foot = window.locator(".dash-window-foot");
    const line = rgb(await head.evaluate(el => getComputedStyle(el).borderBottomColor));
    expect(sharp(await column(page, x, Math.floor(box.top) - 3, 7), edge)).toBe(1);
    expect(sharp(await column(page, x, Math.floor((await rect(head)).bottom) - 4, 7), line)).toBe(1);
    expect(sharp(await column(page, x, Math.floor((await rect(foot)).top) - 3, 7), line)).toBe(1);
    expect(sharp(await column(page, x, Math.floor(box.bottom) - 4, 7), edge)).toBe(1);
    return box;
  };
  // The first time, its data comes after it opens: it opens as tall as its data will make it (85% of this screen,
  // while it loads), and keeps that top (window.tsx, holdHead).
  const first = await sharpLines(await tovsCase(page));
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Case" })).toHaveCount(0);
  // Again, its data in as it opens: centred whole, in the same place.
  const again = await sharpLines(await tovsCase(page));
  expect(again.top).toBe(first.top);
  expect(again.height).toBe(first.height);
});

test("a confirm whose action is too long to share its line with Go back puts the action on top, both at their own widths at the right end", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/bots/bot_mochi/dashboard?page=follow-ups&mock=seeded&fast&mockPages=fixtures");
  await page.getByRole("button", { name: "Clear every strike from this list" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await still(confirm);
  const action = confirm.getByRole("button", { name: "Clear every strike from this list" }), goBack = confirm.getByRole("button", { name: "Go back" });
  const act = await rect(action), cancel = await rect(goBack);
  const foot = await rect(confirm.locator(".dash-modal-foot"));
  // As wide as its words (Go back: Discord's 96px at least), never stretched to the line, packed right.
  const own = (of: Locator) => of.evaluate((el: HTMLElement) => {
    const was = el.style.width;
    el.style.width = "max-content";
    const width = el.getBoundingClientRect().width;
    el.style.width = was;
    return width;
  });
  expect(act.width).toBe(await own(action));
  expect(act.width).toBeLessThan(foot.width);
  expect(act.width + 8 + cancel.width).toBeGreaterThan(foot.width);
  expect(cancel.width).toBe(await own(goBack));
  expect(cancel.width).toBeGreaterThanOrEqual(96);
  expect(act.right).toBe(foot.right);
  expect(cancel.right).toBe(foot.right);
  expect(act.height).toBe(40);
  expect(cancel.top - act.bottom).toBe(8);
});

test("a confirm's last line never holds one word alone", async ({ page }) => {
  await moderation(page);
  const record = await mikasRecord(page);
  await record.getByRole("button", { name: "Warn", exact: true }).click();
  const warn = page.getByRole("alertdialog", { name: "Warn mika?" });
  const line = warn.locator(".dash-modal-text").filter({ hasText: "timeout." });
  await expect(line).toHaveText("That will be strike 4. It sets off a 1 day timeout.");
  await still(warn);
  // The line of each of the last two words.
  const tops = await line.evaluate(el => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node: Node | null = walk.nextNode();
    while (node && !node.textContent?.includes("day timeout.")) node = walk.nextNode();
    const top = (word: string) => {
      const at = node!.textContent!.lastIndexOf(word), range = document.createRange();
      range.setStart(node!, at);
      range.setEnd(node!, at + word.length);
      return Math.round(range.getBoundingClientRect().top);
    };
    return [top("day"), top("timeout.")];
  });
  expect(tops[0]).toBe(tops[1]);
});

test("the case window's spacing, as the boards draw it, at a computer's size and a phone's", async ({ page }) => {
  for (const [width, height, question] of [[1440, 1000, 20], [390, 844, 24]] as const) {
    await moderation(page, width, height);
    const window = await tovsCase(page);
    // The title head's small line sits flush under the title (Mod-Case, Mod-Phone-Case).
    expect((await rect(window.locator(".dash-window-sub"))).top - (await rect(window.locator(".dash-window-name"))).bottom).toBe(0);
    // "Why the bot acted" 12px under the row of facts, as if in the same group.
    const groups = window.locator("dl.dash-facts");
    await expect(groups).toHaveCount(2);
    expect((await rect(groups.last())).top - (await rect(groups.first())).bottom).toBe(12);
    // The first question 20px under APPEAL (24px on a phone, where the board's heading row is 40px).
    const appeal = window.locator(".dash-window-body > .dash-win-section > .dash-win-section-head > .dash-win-section-title");
    await expect(appeal).toHaveText("Appeal");
    const first = window.locator(".dash-win-section-body .dash-win-section-title").first();
    await expect(first).toHaveText("What happened?");
    expect((await rect(first)).top - (await rect(appeal)).bottom).toBe(question);
  }
});
