// Fixed launcher entry. Tenant HTML is interpreted only by Chromium, never by this Node process.
import { readFile, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, BrowserContext, Frame, Page } from "playwright-core";
import type { Socket } from "node:net";
import { frames } from "../runtime/sandbox-wire.ts";
import { browserError, checkBrowserInput, checkJson, UI_BROWSER_LIMITS, type BrowserRequest, type UiBrowserInput, type UiBrowserResult } from "./browser-protocol.ts";

const testHooks = process.argv.includes("--test-hooks");
let browser: Browser | undefined;
let begun = false;
let nextCall = 0;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
const send = frames(process.stdin as unknown as Socket, received => {
  const message = received as BrowserRequest;
  if (message?.type === "render" && !begun) {
    begun = true;
    void render(message.input).then(result => finish({ type: "done", result }), error => finish({ type: "error", error: browserError(error) }));
  } else if (testHooks && (received as { type?: string })?.type === "probe" && !begun) {
    begun = true;
    void probe(received as { parent: number; secretFile: string }).then(result => send({ type: "probe", result }));
  } else if (message?.type === "result" && Number.isSafeInteger(message.id)) {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else { try { checkJson(message.result); request.resolve(message.result); } catch (error) { request.reject(error as Error); } }
  } else void finish({ type: "error", error: browserError("Invalid browser protocol message") });
}, undefined, process.stdout as unknown as Socket);
process.stdin.on("end", () => { void finish(); });
process.stdin.on("error", () => { void finish(); });
// The launcher also applies RLIMIT_CPU, while the parent owns the independent wall-clock deadline.
const deadline = setTimeout(() => { void finish({ type: "error", error: browserError("Browser preview exceeded its deadline") }); }, UI_BROWSER_LIMITS.wallMs);

/** Test-only entry: exercise the actual launcher's kernel boundary, without reporting any file contents. */
async function probe(input: { parent: number; secretFile: string }) {
  const canRead = async (path: string) => readFile(path).then(() => true, () => false);
  const connect = (options: { host?: string; port?: number; path?: string }) => new Promise<string>(resolve => {
    const socket = createConnection(options as Parameters<typeof createConnection>[0]);
    const done = (result: string) => { socket.destroy(); resolve(result); };
    socket.on("connect", () => done("connected"));
    socket.on("error", error => done((error as NodeJS.ErrnoException).code ?? "error"));
    socket.setTimeout(1000, () => done("timeout"));
  });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: {}, stdio: "ignore" });
  return { uid: process.getuid?.(), pid: process.pid, child: child.pid, directory: process.cwd(),
    mode: (await stat(process.cwd())).mode & 0o777, envKeys: Object.keys(process.env).sort(),
    secretReadable: await canRead(input.secretFile), parentEnvironmentReadable: await canRead(`/proc/${input.parent}/environ`),
    ipv4: await connect({ host: "127.0.0.1", port: 1 }), ipv6: await connect({ host: "::1", port: 1 }),
    unix: await connect({ path: join(process.cwd(), "missing.sock") }),
    cpu: (await readFile("/proc/self/limits", "utf8")).split("\n").find(line => line.startsWith("Max cpu time")),
  };
}

let finishing = false;
async function finish(message?: unknown) {
  if (finishing) return;
  finishing = true;
  clearTimeout(deadline);
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error("Browser preview closed")); }
  pending.clear();
  await browser?.close().catch(() => {});
  if (message) send(message);
  process.stdout.end(() => process.exit(0));
}

async function driver(): Promise<typeof import("playwright-core")> {
  const packageFile = testHooks ? createRequire(import.meta.url).resolve("playwright-core/package.json") : "/opt/bot-ui-browser/node_modules/playwright-core/package.json";
  const info = JSON.parse(await readFile(packageFile, "utf8"));
  if (info.version !== "1.64.0") throw new Error("Browser preview requires Playwright 1.64.0");
  // Fixed locations only. No executable, driver or browser URL comes from a bot or tool argument.
  process.env.PLAYWRIGHT_BROWSERS_PATH = testHooks ? "/tmp/camel-bots-browser" : "/opt/bot-ui-browser/browsers";
  return import(pathToFileURL(join(dirname(packageFile), "index.mjs")).href);
}

const escaped = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");
function parentHtml(input: UiBrowserInput, assetUrl: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}html,body{overflow:hidden}</style></head><body><iframe title="Bot preview" sandbox="allow-scripts" referrerpolicy="no-referrer" src=${escaped(assetUrl)}></iframe><script nonce="${input.nonce}">
  const frame=document.querySelector('iframe'), nonce=${escaped(input.nonce)};
  let active;
  addEventListener('message', event=>{
    if(event.source!==frame.contentWindow || event.origin!=='null' || event.data?.type!=='camel-ui-ready' || event.data?.nonce!==nonce || active) return;
    const channel=new MessageChannel(); active=channel.port1;
    active.onmessage=async event=>{
      const message=event.data;
      if(!message || message.type!=='call' || typeof message.id!=='string' || !/^[A-Za-z0-9_-]{1,80}$/.test(message.id)) return;
      try { const result=await window.__camelPreviewCall(message); active?.postMessage({id:message.id,result}); }
      catch(error) { active?.postMessage({id:message.id,error:{code:'call_failed',message:String(error.message||error)}}); }
    };
    active.start();
    frame.contentWindow.postMessage({type:'camel-ui-connect',nonce,context:${escaped(input.context)}},'*',[channel.port2]);
  });
  addEventListener('pagehide',()=>{active?.postMessage({type:'disconnect',error:{code:'preview_closed',message:'Preview closed'}});active?.close();active=null;});
  </script></body></html>`;
}

async function render(input: UiBrowserInput): Promise<UiBrowserResult> {
  checkBrowserInput(input);
  const { chromium } = await driver();
  browser = await chromium.launch({
    headless: true, chromiumSandbox: false, env: {}, timeout: 10_000,
    args: ["--disable-dev-shm-usage", "--disable-breakpad", "--noerrdialogs", "--no-first-run", "--disable-background-networking"],
  });
  const context: BrowserContext = await browser.newContext({
    viewport: input.viewport ?? { width: 1024, height: 768 }, serviceWorkers: "block", acceptDownloads: false,
    permissions: [], javaScriptEnabled: true,
  });
  const result: UiBrowserResult = { screenshot: "", console: [], rpcErrors: [], assertions: [] };
  const log = (type: string, text: string) => { if (result.console.length < 50) result.console.push({ type, text: text.slice(0, 1000) }); };
  const parentUrl = `${input.appOrigin}/__camel_ui_preview__`;
  const assetBase = `${input.assetOrigin}/__camel_ui_preview__/index.html`;
  const assetUrl = `${assetBase}#nonce=${encodeURIComponent(input.nonce)}`;
  let assetLoaded = false;
  const headers = { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store", "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()" };
  await context.route("**/*", async route => {
    const request = route.request();
    if (request.method() !== "GET") return route.abort("blockedbyclient");
    if (request.url() === parentUrl) return route.fulfill({ status: 200, headers: { ...headers, "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${input.nonce}'; style-src 'unsafe-inline'; frame-src ${input.assetOrigin}; connect-src 'none'; object-src 'none'; base-uri 'none'` }, body: parentHtml(input, assetUrl) });
    if (request.url() === assetBase && !assetLoaded) {
      assetLoaded = true;
      return route.fulfill({ status: 200, headers: { ...headers, "Content-Security-Policy": input.csp }, body: input.html });
    }
    log("blocked-request", request.url());
    return route.abort("blockedbyclient");
  });
  const page: Page = await context.newPage();
  context.on("page", popup => { if (popup !== page) void popup.close(); });
  page.on("console", message => log(message.type(), message.text()));
  page.on("pageerror", error => log("error", error.message));
  page.on("download", download => { void download.cancel(); });
  let uiFrame: Frame | null = null;
  let navigationError: Error | undefined;
  page.on("framenavigated", frame => {
    if (frame === uiFrame && frame.url().split("#")[0] !== assetBase) {
      log("error", "The bot page tried to navigate away from its preview");
      navigationError = new Error("The bot page tried to navigate away from its preview");
      void page.close();
    }
  });
  await page.exposeBinding("__camelPreviewCall", async (source, message: unknown) => {
    if (source.frame !== page.mainFrame()) throw new Error("Only the trusted preview parent may call the host");
    const value = message as { id?: unknown; type?: unknown; method?: unknown; args?: unknown };
    if (!value || value.type !== "call" || typeof value.method !== "string" || !/^[A-Za-z][A-Za-z0-9_]*$/.test(value.method) || typeof value.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(value.id)
      || Object.keys(value).some(key => !["id", "type", "method", "args"].includes(key)) || !input.context.methods.includes(value.method)) throw new Error("Invalid or undeclared browser call");
    checkJson(value.args);
    if (++nextCall > UI_BROWSER_LIMITS.calls) throw new Error("Too many calls in one preview; split it into shorter runs");
    const method = value.method;
    return new Promise((resolve, reject) => {
      const id = nextCall;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("The preview call timed out")); }, 10_000);
      pending.set(id, { resolve, reject: error => {
        if (result.rpcErrors.length < 50) result.rpcErrors.push({ method, ...browserError(error, (error as { code?: string }).code ?? "call_failed") });
        reject(error);
      }, timer });
      send({ type: "call", id, method, args: value.args });
    });
  });
  await page.goto(parentUrl, { waitUntil: "load", timeout: 10_000 });
  uiFrame = page.frames().find(frame => frame.url().split("#")[0] === assetBase) ?? null;
  if (!uiFrame) throw new Error("The bot preview frame did not load");
  for (const [index, step] of (input.steps ?? []).entries()) {
    if (step.type === "viewport") { await page.setViewportSize({ width: step.width, height: step.height }); continue; }
    const locator = uiFrame.locator(step.selector);
    if (step.type === "click") await locator.click({ timeout: 2000 }).catch(error => { throw navigationError ?? error; });
    else if (step.type === "type") await locator.fill(step.text, { timeout: 2000 }).catch(error => { throw navigationError ?? error; });
    else {
      try {
        await locator.waitFor({ state: step.visible === false ? "hidden" : "visible", timeout: 2000 });
        const visible = await locator.isVisible();
        let actual = visible ? (await locator.textContent({ timeout: 2000 })) ?? "" : "";
        const until = Date.now() + 2000;
        while (visible && step.text !== undefined && actual !== step.text && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, 20));
          actual = (await locator.textContent({ timeout: 2000 })) ?? "";
        }
        result.assertions.push({ index, selector: step.selector, passed: visible === (step.visible ?? true) && (step.text === undefined || actual === step.text), actual: actual.slice(0, 1000) });
      } catch (error) { result.assertions.push({ index, selector: step.selector, passed: false, error: browserError(error).message }); }
    }
  }
  // A click's asynchronous handler may still be awaiting its RPC. Give those replies and the resulting render a
  // chance to settle before closing the descriptor; otherwise a click-only test would cancel its own write.
  let quietSince = Date.now();
  while (pending.size || Date.now() - quietSince < 50) {
    if (pending.size) quietSince = Date.now();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (navigationError) throw navigationError;
  const screenshot = await page.screenshot({ type: "png", timeout: 3000 }).catch(error => { throw navigationError ?? error; });
  if (screenshot.length > UI_BROWSER_LIMITS.screenshotBytes) throw new Error("The screenshot exceeded 600 KiB; use a smaller viewport so it fits the builder tool result");
  result.screenshot = screenshot.toString("base64");
  if (Buffer.byteLength(JSON.stringify(result)) > UI_BROWSER_LIMITS.resultBytes) throw new Error("The browser result exceeded the builder tool limit; use a smaller viewport or fewer steps");
  return result;
}
