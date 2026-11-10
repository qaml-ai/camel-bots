import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The preview window's top row (chat/test-panel.tsx): its two sides and what is beside them. Where the row is short,
 * things give way in order, and none of them lies over another, leaves the row, or is cut by the box it is in. Each
 * side of the switch stays a whole pill at least 34px wide, so both can be pressed. Read from the boxes where the row
 * has the least room: French as an admin on the Dashboard side, on a 360px phone and at 901px (the window beside the
 * chat is as narrow as a phone there), and a bot that listens in voice on the channel side at 360px.
 */

const FR: Record<string, string> = JSON.parse(readFileSync(new URL("../src/i18n/fr.json", import.meta.url), "utf8"));
type Say = (key: string, values?: Record<string, string>) => string;
const fill = (text: string, values: Record<string, string>) => Object.entries(values).reduce((done, [name, value]) => done.split(`{${name}}`).join(value), text);
const english: Say = (key, values = {}) => fill(key, values);
const french: Say = (key, values = {}) => fill(FR[key] ?? key, values);

/** The chat at `width`, with `bot`'s preview window open on its channel side (over the chat on a phone). */
async function open(page: Page, width: number, bot: string, say: Say) {
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`/?mock=seeded&fast${say === french ? "&lang=fr" : ""}`);
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await page.getByRole("combobox", { name: say("Message camel-builder") }).fill(`@${bot} `);
  if (width < 900) await page.getByRole("button", { name: say("Try {value1} in its test channel", { value1: bot }) }).click();
  const window = page.getByRole("region", { name: say("{value1}'s test channel", { value1: bot }) });
  await expect(window).toBeVisible();
  return window;
}

/**
 * What is wrong with the row, read from the boxes (an empty list when nothing is), and how each side's label and the
 * person "View as" names are shown. A label that has gone to its icon is still in the button for screen readers, in
 * a 1px box out of the flow: it is not drawn, so it is left out.
 */
const read = (window: Locator, say: Say) => window.evaluate((section, name) => {
  const nav = [...section.querySelectorAll("nav")].find(one => one.getAttribute("aria-label") === name)!;
  const row = nav.parentElement!;
  const box = (element: Element) => element.getBoundingClientRect();
  const named = (element: Element) => (element.getAttribute("aria-label") || element.textContent || element.tagName).replace(/\s+/g, " ").trim().slice(0, 40);
  const drawn = (element: Element) => box(element).width >= 1 && box(element).height >= 1 && getComputedStyle(element).position !== "absolute";
  const within = (inner: DOMRect, outer: DOMRect) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
  const sides = [...nav.querySelectorAll(":scope > button")];
  const things = [...sides, ...[...row.children].filter(one => one !== nav)].filter(drawn);
  const wrong: string[] = [];
  if (!within(box(row), box(section))) wrong.push("the row leaves the window");
  for (const thing of things) if (!within(box(thing), box(row))) wrong.push(`${named(thing)}: leaves the row`);
  for (const [index, one] of things.entries()) for (const other of things.slice(index + 1)) {
    const a = box(one), b = box(other);
    if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) wrong.push(`${named(one)} and ${named(other)} meet`);
  }
  // Each side of the switch: a whole pill of at least 34px, in its button, with all it shows inside it.
  for (const side of sides) {
    const pill = side.querySelector(":scope > span")!;
    if (box(side).width < 33.5 || box(pill).width < 33.5) wrong.push(`${named(side)}: ${Math.round(box(pill).width)}px wide`);
    if (!within(box(pill), box(side))) wrong.push(`${named(side)}: its pill is cut by its button`);
    for (const part of pill.children) if (drawn(part) && !within(box(part), box(pill))) wrong.push(`${named(side)}: ${named(part)} is cut by its pill`);
  }
  // Every other button keeps what it shows inside it: View as's eye, face and arrow; Simulate's ⚡.
  for (const button of row.querySelectorAll(":scope > button, :scope > a")) {
    for (const part of button.children) if (drawn(part) && !within(box(part), box(button))) wrong.push(`${named(button)}: ${named(part)} is cut by its button`);
  }
  if (document.documentElement.scrollWidth > innerWidth) wrong.push("the page scrolls sideways");

  // About four letters, in the labels' own font.
  const fourLetters = (element: Element) => {
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;width:4ch";
    element.append(probe);
    const width = box(probe).width;
    probe.remove();
    return width;
  };
  const labels = sides.map(side => {
    const words = side.querySelector(":scope > span > span:not([role])")!;
    const gone = getComputedStyle(words).position === "absolute";
    const text = words.firstElementChild as HTMLElement;
    return { name: named(side), on: side.getAttribute("aria-current") === "page", gone, cut: !gone && text.scrollWidth > text.clientWidth, shown: gone ? 0 : box(words).width, smallest: fourLetters(words) };
  });
  const viewAs = row.querySelector<HTMLElement>(':scope > button[aria-haspopup="menu"][aria-label]');
  const person = viewAs?.querySelector<HTMLElement>(".truncate");
  return {
    wrong,
    labels,
    viewAs: viewAs && person ? { words: getComputedStyle(viewAs.firstElementChild!).display !== "none", cut: person.scrollWidth > person.clientWidth, shown: Math.round(box(person.parentElement!).width) } : null,
  };
}, say("Preview"));

/** Nothing is wrong, and things gave way in order: the side you are not on, then the person, then the side you are on. */
async function holds(window: Locator, say: Say, where: string) {
  const row = await read(window, say);
  expect(row.wrong, where).toEqual([]);
  const on = row.labels.find(label => label.on)!, off = row.labels.find(label => !label.on)!;
  // The side you are on never shows less than its icon and about four letters.
  expect(on.shown, `${where}: ${on.name}`).toBeGreaterThanOrEqual(on.smallest - 0.5);
  // While the side you are not on still has more than its smallest, the person and the side you are on are whole.
  if (!off.gone && off.shown > off.smallest + 0.5) {
    expect(on.cut, `${where}: ${on.name} is cut before ${off.name}`).toBe(false);
    if (row.viewAs) expect(row.viewAs.cut, `${where}: the person is cut before ${off.name}`).toBe(false);
  }
  // The side you are on is cut only once the person has given all its room.
  if (on.cut && row.viewAs) expect(row.viewAs.shown, `${where}: ${on.name} is cut before the person`).toBe(0);
  return row;
}

for (const width of [360, 901]) test(`French, as an admin on the Dashboard side at ${width}px: the row holds`, async ({ page }) => {
  const window = await open(page, width, "mochi", french);
  await window.getByRole("navigation", { name: french("Preview") }).getByRole("button", { name: new RegExp(`^${french("Dashboard")}`) }).click();
  const dashboard = page.getByRole("region", { name: french("{bot}'s dashboard", { bot: "mochi" }) });
  await dashboard.getByRole("button", { name: french("View as you, the owner"), exact: true }).click();
  await page.getByRole("menuitemradio", { name: french("You, as a server admin") }).click();
  await expect(dashboard.getByRole("button", { name: french("View as a server admin"), exact: true })).toBeVisible();
  const row = await holds(dashboard, french, `fr ${width}`);
  // The row is as narrow as a phone's at both widths, so "View as" is the eye there, whatever the browser's width.
  expect(row.viewAs?.words, `fr ${width}: "View as" in words`).toBe(false);
  if (width === 360) {
    // The channel's side has gone to its icon, so everything else is whole.
    expect(row.labels.map(label => label.gone)).toEqual([true, false]);
    expect(row.viewAs?.cut).toBe(false);
  }
});

for (const say of [english, french]) test(`a bot that listens in voice, on the channel side at 360px in ${say === french ? "French" : "English"}: Dashboard goes to its icon, with its tip, before the channel's name gives way`, async ({ page }) => {
  const window = await open(page, 360, "penny", say);
  const row = await holds(window, say, "penny 360");
  expect(row.labels.map(label => label.gone)).toEqual([false, true]);
  // The icon keeps its name for a screen reader, and shows it in a tip.
  const sides = window.getByRole("navigation", { name: say("Preview") });
  await sides.getByRole("button", { name: new RegExp(`^${say("Dashboard")}`) }).hover();
  await expect(page.getByRole("tooltip", { name: say("Dashboard") })).toBeVisible();
});

for (const width of [375, 1280]) test(`in English, where the row has room, every word is whole: ${width}px`, async ({ page }) => {
  const window = await open(page, width, "mochi", english);
  await window.getByRole("navigation", { name: "Preview" }).getByRole("button", { name: /^Dashboard/ }).click();
  const dashboard = page.getByRole("region", { name: "mochi's dashboard" });
  const row = await holds(dashboard, english, `en ${width}`);
  expect(row.labels.map(label => [label.gone, label.cut])).toEqual([[false, false], [false, false]]);
  expect(row.viewAs).toMatchObject({ words: width > 900, cut: false });
  // A label that is all there has no tip (the tips wait 300ms to open).
  await dashboard.getByRole("navigation", { name: "Preview" }).getByRole("button", { name: "try-mochi" }).hover();
  await page.waitForTimeout(500);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});
