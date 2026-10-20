/**
 * Renders og/share.html to public/og.png (1200x630), the picture link previews show (index.html's og:image). Run it
 * from web/ after changing the page: `node --experimental-strip-types og/render.ts`, then commit the PNG.
 */
import { chromium } from "@playwright/test";
import { fileURLToPath } from "node:url";

const html = new URL("./share.html", import.meta.url);
const out = fileURLToPath(new URL("../public/og.png", import.meta.url));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await page.goto(html.href);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: out });
await browser.close();
console.log(`wrote ${out}`);
