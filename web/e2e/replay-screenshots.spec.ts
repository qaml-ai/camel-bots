import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Pictures of a template module's dashboard page, answered by its real handlers' recorded answers
 * (`?mockPages=replay-<name>`, src/api/mock/pages-replay.ts; templates/README.md, "Pictures of a module's page").
 * `REPLAY=<name>` picks the recording: a module (moderation, by default) or a variant of it (moderation-empty);
 * `REPLAY_AS=member` (or `admin`) pictures it as that viewer sees it, pruned for them. For
 * each width (1920, 1440, 1100, 390) and language (en, fr, ja), dark as the app is: every Tab, whole; the confirm
 * window of each Button with one that sits in the Tab outside any list's rows; the first row's Window of each list that
 * opens one; the confirm window of each Button with one that the first rows show, and each a Window shows; and each
 * word the seed searched (`search`), typed into every list's search box. Into SHOTS_DIR (default
 * web/test-results/replay/<name>/) as <name>-<tab or window>-<width>-<locale>.png, with INDEX.md there, one line each. What to click comes from the recorded tree. Run with
 * `SHOTS=1 REPLAY=moderation npx playwright test --project=screenshots e2e/replay-screenshots.spec.ts`.
 * e2e/replay-page.spec.ts is the plain test that the recorded moderation page opens.
 */

const NAME = process.env.REPLAY ?? "moderation";
/** `REPLAY_AS=member` (or `admin`): the page as the owner's preview shows it to that viewer, pruned for them. */
const AS = process.env.REPLAY_AS === "member" || process.env.REPLAY_AS === "admin" ? process.env.REPLAY_AS : "";
const DIR = process.env.SHOTS_DIR ?? fileURLToPath(new URL(`../test-results/replay/${NAME}/`, import.meta.url));
const WIDTHS = [1920, 1440, 1100, 390] as const;
const LOCALES = { en: "English", fr: "French", ja: "Japanese" } as const;
type Locale = keyof typeof LOCALES;

/** The recorded tree, as much of it as the pictures need. */
interface Node { t: string; p?: Record<string, unknown>; c?: unknown[]; row?: Node }
const isNode = (value: unknown): value is Node => typeof (value as Node | null)?.t === "string";
const lit = (prop: unknown): unknown => (prop && typeof prop === "object" && "lit" in prop ? (prop as { lit: unknown }).lit : undefined);
const text = (prop: unknown) => { const value = lit(prop); return typeof value === "string" ? value : ""; };
const slug = (words: string) => words.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "part";
const kids = (node: Node): Node[] => [...(node.c ?? []).filter(isNode), ...(node.row ? [node.row] : [])];

/** Nodes of a subtree that pass `test`, not looking into Windows, nor (with `rows` false) into a list's row template. */
function findAll(node: Node, test: (node: Node) => boolean, rows = true): Node[] {
  if (node.t === "Window") return [];
  const own = test(node) ? [node] : [];
  const inner = rows || (node.t !== "List" && node.t !== "Table") ? kids(node) : (node.c ?? []).filter(isNode);
  return [...own, ...inner.flatMap(child => findAll(child, test, rows))];
}
/** The labels of a subtree's Buttons that ask first: a `confirm`, or fields of their own (a Button's children are its window). */
const confirms = (node: Node) => [...new Set(findAll(node, one => one.t === "Button" && (text(one.p?.confirm) !== "" || (one.c ?? []).some(isNode))).map(one => text(one.p?.label)).filter(Boolean))];

/** The labels of the Buttons that ask first and sit outside every list's rows (and Windows). */
const confirmsOutsideRows = (node: Node) => [...new Set(findAll(node, one => one.t === "Button" && (text(one.p?.confirm) !== "" || (one.c ?? []).some(isNode)), false).map(one => text(one.p?.label)).filter(Boolean))];

const replay = JSON.parse(readFileSync(new URL(`../src/api/mock/replay/${NAME}.json`, import.meta.url), "utf8")) as { module: string; search?: string[]; tree: { title: unknown; root: Node } };
const MODULE = replay.module, WORDS = replay.search ?? [];
const ROOT = replay.tree.root, TITLE = text(replay.tree.title);
const WINDOWS = new Map<string, Node>();
const findWindows = (node: Node) => {
  if (node.t === "Window" && typeof lit(node.p?.id) === "string") WINDOWS.set(text(node.p?.id), node);
  kids(node).forEach(findWindows);
};
findWindows(ROOT);
/** The page's Tabs (or the page itself, without any), each with its lists: what each list's first row asks and opens. */
const tabs = findAll(ROOT, node => node.t === "Tab", false);
const PARTS = (tabs.length ? tabs : [ROOT]).map((node, index) => ({
  index: tabs.length ? index : -1, name: tabs.length ? text(node.p?.title) : "page",
  /** The Tab's own confirm Buttons, outside any list's rows (a list's own are its rows'). */
  loose: confirmsOutsideRows(node),
  lists: findAll(node, one => one.t === "List" || one.t === "Table", false).map(list => ({ confirms: list.row ? confirms(list.row) : [], opens: text(list.p?.opens), search: lit(list.p?.search) !== undefined && lit(list.p?.search) !== false })),
}));

const dashboard = (locale: Locale) => `/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=replay-${NAME}&page=${MODULE}&lang=${locale}${AS ? `&preview=true&as=${AS}` : ""}`;
/** A viewport tall enough for the whole page, which scrolls inside the dashboard's frame. */
const tall = (width: number) => (width < 600 ? 6400 : width < 1200 ? 4200 : 3600);
const normal = (width: number) => ({ width, height: width < 600 ? 844 : 900 });
/** Its opening animations done, so it is where it stays. */
const still = (of: Locator) => of.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(one => one.finished.catch(() => null)))).then(() => undefined);
/** Every part that loads, loaded. */
const loaded = async (scope: Locator) => {
  await expect(scope.locator(".dash-skel")).toHaveCount(0, { timeout: 15_000 });
  await expect(scope.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 15_000 });
};

// The page's pictures go through its image proxy, which the mock has no server for: here it answers with Discord's own
// file (people's default avatars), so the pictures show what a viewer sees. Anything else, or no network: not found.
async function avatars(page: Page) {
  await page.route("**/api/pages/img?*", async route => {
    const target = new URL(route.request().url()).searchParams.get("u");
    if (!target?.startsWith("https://cdn.discordapp.com/")) return route.fulfill({ status: 404 });
    try { await route.fulfill({ response: await route.fetch({ url: target }) }); } catch { await route.fulfill({ status: 502 }); }
  });
}

test.describe("pictures of a recorded page", () => {
  test.skip(!process.env.SHOTS, "set SHOTS=1 (and REPLAY=<module>) to take pictures");

  /**
   * INDEX.md from every test's own list. Workers share nothing but the folder, so no file is read, changed and written
   * back by two of them: each test writes its own fragment (whole, under its own temporary name, then renamed into
   * place), and each then assembles INDEX.md under its own temporary name until the fragments it read are all there
   * are (a later one reads them all, so the last to end writes the whole index).
   */
  function writeIndex(me: string) {
    const own = `${DIR}/.index`;
    let count = -1;
    while (true) {
      const files = existsSync(own) ? readdirSync(own).filter(name => name.endsWith(".json")).sort() : [];
      if (files.length === count) return;
      count = files.length;
      const lines = files.flatMap(name => JSON.parse(readFileSync(`${own}/${name}`, "utf8")) as Array<[string, string]>).sort(([a], [b]) => a.localeCompare(b));
      writeFileSync(`${DIR}/.INDEX.${me}.tmp`, `# ${NAME}'s page, recorded\n\n${lines.map(([file, what]) => `- \`${file}\`: ${what}`).join("\n")}\n`);
      renameSync(`${DIR}/.INDEX.${me}.tmp`, `${DIR}/INDEX.md`);
    }
  }

  for (const width of WIDTHS) {
    for (const locale of Object.keys(LOCALES) as Locale[]) {
      test(`${NAME}${AS ? ` as ${AS}` : ""} at ${width} in ${locale}`, async ({ page }) => {
        test.setTimeout(600_000);
        mkdirSync(`${DIR}/.index`, { recursive: true });
        const taken: Array<[string, string]> = [];
        const where = `${width} wide, in ${LOCALES[locale]}`;
        const shot = async (name: string, what: string, of?: Locator) => {
          const file = `${NAME}${AS ? `-as-${AS}` : ""}-${name}-${width}-${locale}.png`;
          if (of) await of.screenshot({ path: `${DIR}/${file}`, animations: "disabled" });
          else await page.screenshot({ path: `${DIR}/${file}`, fullPage: false, animations: "disabled" });
          taken.push([file, `${what}, ${where}`]);
        };
        /** A confirm window, pictured, then closed with Escape. */
        const confirm = async (button: Locator, name: string, what: string) => {
          await button.click();
          const asks = page.getByRole("alertdialog");
          await expect(asks).toBeVisible();
          await still(asks);
          await shot(name, what);
          await page.keyboard.press("Escape");
          await expect(asks).toHaveCount(0);
        };
        await avatars(page);
        await page.setViewportSize(normal(width));
        await page.goto(dashboard(locale));
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.getByRole("heading", { name: TITLE, level: 2 })).toBeVisible();
        const pictured = new Set<string>();
        for (const part of PARTS) {
          const panel = part.index < 0 ? page.locator("body") : page.locator('.dash-tab-panel[data-state="active"]');
          await page.setViewportSize({ width, height: tall(width) });
          if (part.index >= 0) {
            // By name: a viewer's own page (REPLAY_AS) leaves out the tabs it may not see.
            const tab = page.locator(".dash-tabs-list").getByRole("tab", { name: new RegExp(`^${part.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`) }).first();
            if (!(await tab.count())) continue;
            await tab.click();
          }
          await loaded(panel);
          await page.waitForTimeout(400);
          await shot(slug(part.name), `the ${part.name} tab, whole`);
          await page.setViewportSize(normal(width));
          // The Tab's own Buttons that ask first (outside the lists' rows), in the page and not in a row.
          for (const label of part.loose) {
            const button = panel.locator("button:not(:is(.dash-list, .dash-table) *)").filter({ hasText: new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`) }).first();
            if (await button.count() && await button.isVisible()) await confirm(button, `${slug(part.name)}-${slug(label)}-page`, `${label}'s confirm window, a button of ${part.name} outside the lists`);
          }
          // Each searched word in each list's search box, then the box emptied.
          const boxes = panel.locator('input[type="search"]'), searchable = part.lists.filter(one => one.search).length;
          for (let at = 0; at < Math.min(searchable, await boxes.count()); at++) {
            for (const word of WORDS) {
              await boxes.nth(at).fill(word);
              await boxes.nth(at).press("Enter");
              await loaded(panel);
              await page.waitForTimeout(300);
              await boxes.nth(at).scrollIntoViewIfNeeded();
              await shot(`${slug(part.name)}-search-${slug(word)}${searchable > 1 ? `-${at + 1}` : ""}`, `the ${part.name} tab with "${word}" searched${searchable > 1 ? ` in its list ${at + 1}` : ""}`);
            }
            if (WORDS.length) { await boxes.nth(at).fill(""); await boxes.nth(at).press("Enter"); await loaded(panel); }
          }
          // The lists the part draws, outermost only, as the tree has them.
          const lists = panel.locator(":is(ul.dash-list, table.dash-table):not(:is(.dash-list, .dash-table) *)");
          const count = await lists.count();
          for (let at = 0; at < count; at++) {
            const list = part.lists.length === count ? part.lists[at]! : { confirms: [...new Set(part.lists.flatMap(one => one.confirms))], opens: part.lists.find(one => one.opens)?.opens ?? "" };
            const row = lists.nth(at).locator(":scope > li.dash-item, :scope > tbody > tr").first();
            if (!(await row.count())) continue;
            for (const label of list.confirms) {
              const button = row.getByRole("button", { name: label, exact: true }).first();
              if (await button.isVisible()) await confirm(button, `${slug(part.name)}-${slug(label)}`, `${label}'s confirm window on the first row of ${part.name}`);
            }
            const window = list.opens ? WINDOWS.get(list.opens) : undefined;
            if (!window) continue;
            const title = text(window.p?.title) || list.opens;
            await row.locator(".dash-open").first().click();
            const dialog = page.getByRole("dialog", { name: title });
            await expect(dialog).toBeVisible();
            await loaded(dialog);
            await still(dialog);
            await page.waitForTimeout(300);
            await shot(`${slug(part.name)}-window-${slug(title)}`, `the ${title} window, opened from the first row of ${part.name}`);
            // Each Window's confirm windows once, from the first row that opens it.
            if (!pictured.has(list.opens)) {
              pictured.add(list.opens);
              for (const label of window.row ? confirms(window.row) : []) {
                const button = dialog.getByRole("button", { name: label, exact: true }).first();
                if (await button.isVisible()) await confirm(button, `window-${slug(title)}-${slug(label)}`, `${label}'s confirm window in the ${title} window`);
              }
            }
            await page.keyboard.press("Escape");
            await expect(dialog).toHaveCount(0);
          }
        }
        const mine = `${width}-${locale}`;
        writeFileSync(`${DIR}/.index/.${mine}.tmp`, JSON.stringify(taken));
        renameSync(`${DIR}/.index/.${mine}.tmp`, `${DIR}/.index/${mine}.json`);
        writeIndex(mine);
      });
    }
  }
});
