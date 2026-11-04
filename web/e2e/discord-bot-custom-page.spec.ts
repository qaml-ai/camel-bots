import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/** A fixture document exercises the real iframe/MessageChannel path; production artifacts are covered in ui-browser.test.ts. */
async function assetFixture(page: Page) {
  await page.route("https://bot-ui.camelai.test/preview/mock", async route => {
    const appOrigin = new URL(page.url()).origin;
    await route.fulfill({ contentType: "text/html", headers: { "content-security-policy": `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; frame-ancestors ${appOrigin}` }, body: `<!doctype html>
<html><body><output id="identity"></output><output id="guild"></output><output id="count">Loading</output><output id="error"></output><button id="increment">Increment</button>
<script>
const nonce = new URLSearchParams(location.hash.slice(1)).get('nonce');
let port, sequence = 0;
const pending = new Map();
const call = (method, args) => new Promise((resolve, reject) => { const id = String(++sequence); pending.set(id, { resolve, reject }); port.postMessage({ id, type: 'call', method, args }); });
addEventListener('message', event => {
  if (port || event.source !== parent || event.origin !== ${JSON.stringify(appOrigin)} || event.data?.type !== 'camel-ui-connect' || event.data.nonce !== nonce || event.ports.length !== 1) return;
  port = event.ports[0];
  port.onmessage = event => {
    if (event.data?.type === 'disconnect') { document.querySelector('#error').textContent = event.data.error.message; return; }
    const entry = pending.get(event.data?.id); if (!entry) return; pending.delete(event.data.id);
    event.data.error ? entry.reject(event.data.error) : entry.resolve(event.data.result);
  };
  port.start();
  document.querySelector('#identity').textContent = event.data.context.user.name + ' · ' + event.data.context.bot.name;
  document.querySelector('#guild').textContent = event.data.context.guild?.name ?? 'Bot defaults';
  call('count', null).then(value => document.querySelector('#count').textContent = String(value));
});
document.querySelector('#increment').addEventListener('click', async () => {
  try { document.querySelector('#count').textContent = String(await call('increment', {})); }
  catch (error) { document.querySelector('#error').textContent = error.message; }
});
parent.postMessage({ type: 'camel-ui-ready', nonce }, ${JSON.stringify(appOrigin)});
</script></body></html>` });
  });
}

async function open(page: Page) {
  await assetFixture(page);
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings&uiPreview=1");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const custom = page.getByRole("region", { name: "Custom page", exact: true });
  await custom.getByRole("button", { name: "Open custom page", exact: true }).click();
  return custom;
}

test("custom preview is opaque, keeps test data across reloads and preserves standard settings", { tag: "@smoke" }, async ({ page }) => {
  const custom = await open(page);
  const iframe = custom.locator("iframe"), frame = iframe.contentFrame();
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
  await expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(frame.locator("#count")).toHaveText("0");
  await expect(frame.locator("#guild")).toHaveText("Dice Goblins");
  expect(await frame.locator("body").evaluate(() => {
    try { void parent.document.body; return "escaped"; } catch { return location.origin === "https://bot-ui.camelai.test" && self.origin === "null" ? "opaque" : self.origin; }
  })).toBe("opaque");
  await frame.getByRole("button", { name: "Increment", exact: true }).click();
  await expect(frame.locator("#count")).toHaveText("1");
  const firstUrl = await iframe.getAttribute("src");
  await custom.getByRole("button", { name: "Reload page", exact: true }).click();
  await expect(frame.locator("#count")).toHaveText("1");
  expect(await iframe.getAttribute("src")).not.toBe(firstUrl);

  await custom.getByLabel("Custom page server", { exact: true }).selectOption("");
  await expect(frame.locator("#guild")).toHaveText("Bot defaults");
  await expect(frame.locator("#count")).toHaveText("1");
  await custom.getByRole("button", { name: "Standard settings", exact: true }).click();
  await expect(iframe).toHaveCount(0);
  const config = page.getByRole("region", { name: "Configuration", exact: true });
  await config.getByLabel("Greeting", { exact: true }).fill("Standard settings stay available");
  await config.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(config.getByRole("button", { name: "Save settings", exact: true })).toBeDisabled();
  await custom.getByRole("button", { name: "Open custom page", exact: true }).click();
  await expect(frame.locator("#count")).toHaveText("1");
});

test("resetting preview invalidates the old page and reload opens fresh test data", async ({ page }) => {
  const custom = await open(page), frame = custom.locator("iframe").contentFrame();
  await expect(frame.locator("#count")).toHaveText("0");
  await frame.getByRole("button", { name: "Increment", exact: true }).click();
  await expect(frame.locator("#count")).toHaveText("1");
  await page.evaluate(async () => (window as unknown as MockWindow).api.resetPreview("bot_mochi"));
  await frame.getByRole("button", { name: "Increment", exact: true }).click();
  await expect(custom.getByRole("alert")).toHaveText("This preview changed or expired. Reload it to continue.");
  await custom.getByRole("button", { name: "Reload page", exact: true }).click();
  await expect(custom.getByRole("alert")).toHaveCount(0);
  await expect(frame.locator("#count")).toHaveText("0");
  await frame.getByRole("button", { name: "Increment", exact: true }).click();
  await expect(frame.locator("#count")).toHaveText("1");
});

test("reload failures preserve the selected server when the owner retries", async ({ page }) => {
  const custom = await open(page), frame = custom.locator("iframe").contentFrame();
  await expect(frame.locator("#guild")).toHaveText("Dice Goblins");
  const server = await custom.getByLabel("Custom page server", { exact: true }).inputValue();
  await page.evaluate(() => {
    const api = (window as unknown as MockWindow).api, original = api.botUiPreview;
    let fail = true;
    api.botUiPreview = async (id, guild) => { if (fail) { fail = false; throw new Error("The preview could not be opened"); } return original(id, guild); };
  });
  await custom.getByRole("button", { name: "Reload page", exact: true }).click();
  await expect(custom.getByRole("alert")).toHaveText("The preview could not be opened");
  await expect(custom.locator("iframe")).toHaveCount(0);
  await custom.getByRole("button", { name: "Reload page", exact: true }).click();
  await expect(custom.getByLabel("Custom page server", { exact: true })).toHaveValue(server);
  await expect(frame.locator("#guild")).toHaveText("Dice Goblins");
});
