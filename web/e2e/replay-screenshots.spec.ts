import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Pictures of a template module's dashboard page, answered by its real handlers' recorded answers
 * (`?mockPages=replay-<name>`, src/api/mock/pages-replay.ts; templates/README.md, "Pictures of a module's page").
 * `REPLAY=<name>` picks the recording: a module (moderation, by default) or a variant of it (moderation-empty); several,
 * comma-separated, are pictured in one run. `REPLAY_AS=member` or `admin` pictures it as that viewer sees it (the owner's
 * preview, pruned for them; `-as-<who>` in the file names). Times read in New York's. A page with no Tabs showing (one
 * Section, its Tabs hidden by `unless`) is pictured as one "page" picture, and its windows as usual. For
 * each width (1920, 1440, 1100, 390) and language (en, fr, ja), dark as the app is: every Tab, whole; the confirm
 * window of each Button with one that sits in the Tab outside any list's rows; the first row's Window of each list that
 * opens one; the confirm window of each Button with one that the first rows show, and each a Window shows; and each
 * word the seed searched (`search`), typed into every list's search box. Into SHOTS_DIR (default
 * web/replay-shots/<name>/, which Playwright's start-of-run wipe of test-results leaves alone) as <name>-<tab or window>-<width>-<locale>.png, with INDEX.md there, one line each. What to click comes from the recorded tree. Run with
 * `SHOTS=1 REPLAY=moderation npx playwright test --project=screenshots e2e/replay-screenshots.spec.ts`.
 * e2e/replay-page.spec.ts is the plain test that the recorded moderation page opens.
 */

const NAMES = (process.env.REPLAY ?? "moderation").split(",").map(name => name.trim()).filter(Boolean);
/** `REPLAY_AS=member` (or `admin`): the page as the owner's preview shows it to that viewer, pruned for them. */
const AS = process.env.REPLAY_AS === "member" || process.env.REPLAY_AS === "admin" ? process.env.REPLAY_AS : "";
const dirOf = (name: string) => process.env.SHOTS_DIR ? (NAMES.length > 1 ? `${process.env.SHOTS_DIR}/${name}` : process.env.SHOTS_DIR) : fileURLToPath(new URL(`../replay-shots/${name}/`, import.meta.url));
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

/** A recording, read: its tree's Windows, and the parts to picture (each Tab, or the page itself when no Tab shows). */
function recording(NAME: string) {
  const replay = JSON.parse(readFileSync(new URL(`../src/api/mock/replay/${NAME}.json`, import.meta.url), "utf8")) as { module: string; search?: string[]; tree: { title: unknown; root: Node } };
  const MODULE = replay.module, WORDS = replay.search ?? [];
  const ROOT = replay.tree.root, TITLE = text(replay.tree.title);
  const WINDOWS = new Map<string, Node>();
  const findWindows = (node: Node) => {
    if (node.t === "Window" && typeof lit(node.p?.id) === "string") WINDOWS.set(text(node.p?.id), node);
    kids(node).forEach(findWindows);
  };
  findWindows(ROOT);
  const partOf = (node: Node, index: number, name: string) => ({
    index, name,
    /** The part's own confirm Buttons, outside any list's rows (a list's own are its rows'). */
    loose: confirmsOutsideRows(node),
    lists: findAll(node, one => one.t === "List" || one.t === "Table", false).map(list => ({ confirms: list.row ? confirms(list.row) : [], opens: text(list.p?.opens), search: lit(list.p?.search) !== undefined && lit(list.p?.search) !== false })),
  });
  /** A subtree without its Tabs: what the page draws when they are hidden. */
  const withoutTabs = (node: Node): Node => ({ ...node, ...(node.c ? { c: node.c.filter(one => !(isNode(one) && one.t === "Tab")).map(one => (isNode(one) ? withoutTabs(one) : one)) } : {}) });
  const tabs = findAll(ROOT, node => node.t === "Tab", false);
  return {
    NAME, MODULE, WORDS, TITLE, WINDOWS, DIR: dirOf(NAME), hasTabs: tabs.length > 0,
    /** The page's Tabs, each with its lists: what each list's first row asks and opens. */
    TABS: tabs.map((node, index) => partOf(node, index, text(node.p?.title))),
    /** The page itself, for when no Tab shows. */
    PAGE: partOf(withoutTabs(ROOT), -1, "page"),
  };
}

const dashboard = (NAME: string, MODULE: string, locale: Locale) => `/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=replay-${NAME}&page=${MODULE}&lang=${locale}${AS ? `&preview=true&as=${AS}` : ""}`;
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
  // Times in the pictures read naturally, not in UTC.
  test.use({ timezoneId: "America/New_York" });

  /**
   * INDEX.md from every test's own list. Each test writes its own fragment (whole, under a temporary name, then renamed
   * into place) and then assembles INDEX.md under an exclusive lock (a directory made with mkdir, which only one worker
   * can make; the others retry, and a lock older than 30 s is broken). Each holder reads every fragment there is and
   * writes the index whole (temporary name, then rename), so no two assemble at once, and as every test's fragment is
   * there before it asks for the lock, the last to hold it writes the index of them all.
   */
  async function writeIndex(NAME: string, DIR: string, me: string) {
    const own = `${DIR}/.index`, lock = `${DIR}/.index.lock`;
    for (let tries = 0; ; tries++) {
      try { mkdirSync(lock); break; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try { if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { recursive: true, force: true }); } catch { /* released meanwhile */ }
        await new Promise(done => setTimeout(done, 25 + Math.random() * 50));
      }
    }
    try {
      const files = readdirSync(own).filter(name => name.endsWith(".json")).sort();
      const lines = files.flatMap(name => JSON.parse(readFileSync(`${own}/${name}`, "utf8")) as Array<[string, string]>).sort(([a], [b]) => a.localeCompare(b));
      writeFileSync(`${DIR}/.INDEX.${me}.tmp`, `# ${NAME}'s page, recorded\n\n${lines.map(([file, what]) => `- \`${file}\`: ${what}`).join("\n")}\n`);
      renameSync(`${DIR}/.INDEX.${me}.tmp`, `${DIR}/INDEX.md`);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  for (const NAME of NAMES) {
  const { MODULE, WORDS, TITLE, WINDOWS, DIR, hasTabs, TABS, PAGE } = recording(NAME);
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
          taken.push([file, `${what}, ${where}${covered.splice(0).map(one => `; ${one}`).join("")}`]);
        };
        /** Clicks noted for the next picture's INDEX line: each one another element covered, so it was sent in the page. */
        const covered: string[] = [];
        /**
         * A click with 5 seconds to land (Playwright's own retry on a covered element lasts about 10 minutes): else the
         * click is dispatched in the page, and the next INDEX line says so.
         */
        const press = async (target: Locator, what: string) => {
          try { await target.click({ timeout: 5_000 }); } catch {
            await target.dispatchEvent("click");
            covered.push(`${what} was covered by another element, so its click was sent in the page`);
          }
        };
        /** The viewport grown until nothing in `scope` scrolls (a tall window shows whole), for `picture`, then back to normal. */
        const whole = async (scope: Locator, picture: () => Promise<void>) => {
          let height = normal(width).height;
          for (let n = 0; n < 4; n++) {
            const extra = await scope.evaluate(el => Math.max(0, ...[el, ...el.querySelectorAll("*")].filter(one => /auto|scroll/.test(getComputedStyle(one).overflowY)).map(one => one.scrollHeight - one.clientHeight)));
            if (extra <= 1 || height >= 6400) break;
            height = Math.min(6400, height + extra + 8);
            await page.setViewportSize({ width, height });
            await page.waitForTimeout(250);
          }
          await still(scope);
          await picture();
          await page.setViewportSize(normal(width));
        };
        /** The page grown until nothing on it scrolls (up to 12,000px), so a tall page's picture is whole, not cut at its first height. */
        const grow = async () => {
          for (let n = 0; n < 4; n++) {
            const height = page.viewportSize()?.height ?? normal(width).height;
            const extra = await page.locator("body").evaluate(el => Math.max(0, ...[el, ...el.querySelectorAll("*")].filter(one => /auto|scroll/.test(getComputedStyle(one).overflowY)).map(one => one.scrollHeight - one.clientHeight)));
            if (extra <= 1 || height >= 12_000) break;
            await page.setViewportSize({ width, height: Math.min(12_000, height + extra + 8) });
            await page.waitForTimeout(250);
          }
        };
        /** A confirm window, pictured, then closed with Escape. */
        const confirm = async (button: Locator, name: string, what: string) => {
          // A button inside a closed fold isn't drawn until the fold opens: open the closed folds until it shows. One
          // that never shows is left out (isEnabled would wait for it until the test's timeout).
          // Only the folds where the button lives: an open Window's, else the active tab's (never a fold behind a window).
          const dialogs = page.getByRole("dialog");
          const holder = (await dialogs.count()) ? dialogs.last() : page.locator('.dash-tab-panel[data-state="active"]').or(page.locator("body")).first();
          const closedHeads = holder.locator('.dash-fold-head[aria-expanded="false"]');
          for (let n = 0; n < 20 && !(await button.count()) && (await closedHeads.count()); n++) await press(closedHeads.first(), "a fold's header");
          if (!(await button.count())) {
            console.log(`replay pictures: ${what}: its button isn't on the page, so it isn't pictured`);
            return;
          }
          // A disabled button never opens its window, and a click on it would wait for it: pictured closed.
          if (!(await button.isEnabled())) {
            await button.scrollIntoViewIfNeeded();
            await shot(`${name}-disabled`, `${what}, its button disabled (no window)`);
            return;
          }
          await press(button, `the ${name} button`);
          const asks = page.getByRole("alertdialog");
          // A busy sprite can take longer than expect's 5 s to draw it (seen once at 1100 fr; the rerun passed).
          await expect(asks).toBeVisible({ timeout: 15_000 });
          await still(asks);
          await whole(asks, () => shot(name, what));
          await page.keyboard.press("Escape");
          await expect(asks).toHaveCount(0);
        };
        /** Every closed fold in `scope` opened (and any it shows), pictured once, then closed again; nothing without folds. */
        const folds = async (scope: Locator, name: string, what: string, inWindow = false) => {
          const closed = scope.locator('.dash-fold-head[aria-expanded="false"]');
          let opened = 0;
          while (opened < 60 && (await closed.count())) {
            await closed.first().scrollIntoViewIfNeeded();
            await press(closed.first(), "a fold's header");
            opened++;
            await loaded(scope);
          }
          if (!opened) return;
          await still(scope);
          await page.waitForTimeout(400);
          const picture = () => shot(name, `${what}, every fold open`);
          await (inWindow ? whole(scope, picture) : grow().then(picture));
          const open = scope.locator('.dash-fold-head[aria-expanded="true"]');
          for (let n = 0; n < 60 && (await open.count()); n++) await press(open.last(), "a fold's header");
        };
        await avatars(page);
        await page.setViewportSize(normal(width));
        await page.goto(dashboard(NAME, MODULE, locale));
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.getByRole("heading", { name: TITLE, level: 2, exact: true })).toBeVisible();
        const pictured = new Set<string>();
        // Tabs the page hides (`unless`, as on a new server) leave none to click: the page itself is the one picture.
        let parts = [PAGE];
        if (hasTabs) {
          await page.locator(".dash-tabs-list").first().waitFor({ timeout: 5_000 }).catch(() => undefined);
          if (await page.locator(".dash-tabs-list").getByRole("tab").count()) parts = TABS;
        }
        for (const part of parts) {
          const panel = part.index < 0 ? page.locator("body") : page.locator('.dash-tab-panel[data-state="active"]');
          await page.setViewportSize({ width, height: tall(width) });
          if (part.index >= 0) {
            // By name, a count badge allowed: a viewer's own page (REPLAY_AS) leaves out the tabs they may not see.
            const tab = page.locator(".dash-tabs-list").getByRole("tab", { name: new RegExp(`^${part.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s*[\\d.,+kKmM]+)?\\s*$`) }).first();
            if (!(await tab.count())) continue;
            await tab.click();
          }
          await loaded(panel);
          await page.waitForTimeout(400);
          await grow();
          await shot(slug(part.name), `the ${part.name} tab, whole`);
          await folds(panel, `${slug(part.name)}-folds-open`, `the ${part.name} tab, whole`);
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
            // A viewer whose Window was pruned (REPLAY_AS=member, a staff Window) has rows that open nothing.
            if (!(await row.locator(".dash-open").count())) continue;
            await press(row.locator(".dash-open").first(), `the first row (opening the ${title} window)`);
            const dialog = page.getByRole("dialog", { name: title });
            await expect(dialog).toBeVisible();
            await loaded(dialog);
            await still(dialog);
            await page.waitForTimeout(300);
            await whole(dialog, () => shot(`${slug(part.name)}-window-${slug(title)}`, `the ${title} window, opened from the first row of ${part.name}`));
            await folds(dialog, `${slug(part.name)}-window-${slug(title)}-folds-open`, `the ${title} window, opened from the first row of ${part.name}`, true);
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
        const mine = `${AS ? `as-${AS}-` : ""}${width}-${locale}`;
        writeFileSync(`${DIR}/.index/.${mine}.tmp`, JSON.stringify(taken));
        renameSync(`${DIR}/.index/.${mine}.tmp`, `${DIR}/.index/${mine}.json`);
        await writeIndex(NAME, DIR, mine);
      });
    }
  }
  }
});
