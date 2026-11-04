import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Confined, sandboxDir } from "../src/runtime/sandbox.ts";
import { renderUi } from "../src/ui/browser.ts";
import { checkBrowserInput, uiBrowserArtifactProblem, type UiBrowserInput } from "../src/ui/browser-protocol.ts";
import { buildBotUi, type BotUiBuildManifest } from "../src/runtime/ui-build.ts";

const appOrigin = "https://app.preview.invalid", assetOrigin = "https://assets.preview.invalid";
const nonce = "0123456789abcdef0123456789abcdef";
const input = (script = "", html = "<output id=count>0</output><input id=name><button id=add>Add</button>"): UiBrowserInput => ({
  appOrigin, assetOrigin, nonce, context: { user: { id: "owner", name: "Owner", isOwner: true }, guild: { id: "guild", name: "Guild" }, bot: { id: "bot", name: "Bot" }, preview: true, methods: ["increment", "forbidden"] },
  html: `<!doctype html><html><head></head><body>${html}<script>${script}</script></body></html>`,
  csp: `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${appOrigin}`,
});
const enabled = process.env.UI_BROWSER_TEST === "1";

test("browser input accepts only bounded fixed-origin preview actions and fails closed without isolation", async () => {
  const base = input();
  checkBrowserInput(base);
  checkBrowserInput({ ...base, appOrigin: "http://localhost:5173", assetOrigin: "http://127.0.0.1:8081" });
  assert.throws(() => checkBrowserInput({ ...base, appOrigin: "http://public.example" }), /origins/);
  assert.throws(() => checkBrowserInput({ ...base, appOrigin: assetOrigin }), /differ/);
  assert.throws(() => checkBrowserInput({ ...base, assetOrigin: "https://assets.preview.invalid/path" }), /origins/);
  assert.throws(() => checkBrowserInput({ ...base, steps: [{ type: "navigate", url: "https://example.com" }] as never }), /step/);
  assert.throws(() => checkBrowserInput({ ...base, viewport: { width: 9999, height: 9999 } }), /viewport/);
  assert.throws(() => checkBrowserInput({ ...base, context: { ...base.context, bot: { id: "bot", name: "x".repeat(33_000) } } }), /32 KiB/);
  assert.match(uiBrowserArtifactProblem('"'.repeat(2 * 1024 * 1024 - 100), base.csp)!, /encoded/);
  assert.throws(() => checkBrowserInput({ ...base, html: "\\".repeat(1_900_000), steps: Array.from({ length: 20 }, () => ({ type: "type", selector: "input", text: "界".repeat(8192) })) }), /transport/);
  if (!sandboxDir()) await assert.rejects(renderUi(base, async () => null), /isolated browser image/);
});

test("a real opaque preview frame uses the trusted parent RPC bridge, renders input and reports failures", { skip: !enabled, timeout: 35_000 }, async () => {
  assert.ok(sandboxDir(), "run the browser suite under agent-launcher");
  const script = `
    const nonce=new URLSearchParams(location.hash.slice(1)).get('nonce');
    let port,id=0; const pending=new Map();
    addEventListener('message',event=>{
      if(event.origin!==${JSON.stringify(appOrigin)} || event.data?.type!=='camel-ui-connect' || event.data.nonce!==nonce) return;
      port=event.ports[0]; port.onmessage=event=>{const request=pending.get(event.data.id);if(!request)return;pending.delete(event.data.id);event.data.error?request.reject(event.data.error):request.resolve(event.data.result)};port.start();
      document.querySelector('#identity').textContent=event.data.context.user.id+':'+event.data.context.guild.id;
      document.querySelector('#ready').hidden=false;
    });
    const call=(method,args)=>new Promise((resolve,reject)=>{const request=String(++id);pending.set(request,{resolve,reject});port.postMessage({type:'call',id:request,method,args})});
    parent.postMessage({type:'camel-ui-ready',nonce},${JSON.stringify(appOrigin)});
    document.querySelector('#add').onclick=async()=>{document.querySelector('#count').textContent=String(await call('increment',{name:document.querySelector('#name').value}))};
    document.querySelector('#denied').onclick=async()=>{try{await call('forbidden',{})}catch(error){document.querySelector('#error').textContent=error.message}};
    try { parent.document.body.dataset.escaped='yes'; } catch { document.querySelector('#boundary').textContent='opaque'; }
    window.__camelPreviewCall({type:'call',id:'100',method:'increment',args:{}}).then(()=>{document.querySelector('#direct').textContent='escaped'},()=>{document.querySelector('#direct').textContent='denied'});
    fetch('https://example.com/leak').catch(()=>{document.querySelector('#network').textContent='blocked'});
  `;
  const base = input(script, `<output id=identity></output><span id=ready hidden>Ready</span><output id=count>0</output><input id=name><button id=add>Add</button><button id=denied>Denied</button><output id=error></output><output id=boundary></output><output id=network></output><output id=direct></output>`);
  const calls: Array<{ method: string; args: unknown }> = [];
  let increments = 0, completed = 0;
  const result = await renderUi({ ...base, steps: [
    { type: "assert", selector: "#ready", text: "Ready" },
    { type: "type", selector: "#name", text: "Ada" },
    { type: "click", selector: "#add" },
    { type: "assert", selector: "#count", text: "1" },
    { type: "assert", selector: "#identity", text: "owner:guild" },
    { type: "assert", selector: "#boundary", text: "opaque" },
    { type: "assert", selector: "#network", text: "blocked" },
    { type: "assert", selector: "#direct", text: "denied" },
    { type: "click", selector: "#denied" },
    { type: "assert", selector: "#error", text: "Method forbidden" },
    { type: "viewport", width: 390, height: 844 },
    { type: "assert", selector: "#count", text: "wrong on purpose" },
    { type: "click", selector: "#add" },
  ] }, async (method, args) => {
    calls.push({ method, args });
    if (method === "forbidden") throw new Error("Method forbidden");
    if (++increments === 2) await new Promise(resolve => setTimeout(resolve, 150));
    completed++;
    return 1;
  });
  assert.deepEqual(calls, [{ method: "increment", args: { name: "Ada" } }, { method: "forbidden", args: {} }, { method: "increment", args: { name: "Ada" } }]);
  assert.equal(completed, 2, "the final click's RPC must settle before the browser returns");
  assert.ok(result.assertions.slice(0, -1).every(assertion => assertion.passed), JSON.stringify(result.assertions));
  assert.equal(result.assertions.at(-1)?.passed, false);
  assert.deepEqual(result.rpcErrors, [{ method: "forbidden", code: "call_failed", message: "Method forbidden" }]);
  const png = Buffer.from(result.screenshot, "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 390);
  assert.equal(png.readUInt32BE(20), 844);
  if (process.env.UI_BROWSER_SCREENSHOT) await writeFile(process.env.UI_BROWSER_SCREENSHOT, png, { mode: 0o600 });
  assert.ok(result.console.some(line => /Content Security Policy|connect-src/i.test(line.text)));
});

test("the browser kernel boundary removes credentials, blocks network and cleans its entire process tree", { skip: !enabled || process.platform !== "linux", timeout: 15_000 }, async t => {
  assert.ok(sandboxDir());
  const directory = await mkdtemp(join(tmpdir(), "ui-parent-secret-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secretFile = join(directory, "secret");
  await writeFile(secretFile, "a test sentinel", { mode: 0o600 });
  const child = new Confined("browser", { command: process.execPath, args: [] });
  t.after(() => child.kill());
  const probe = await new Promise<Record<string, any>>((resolve, reject) => {
    child.listen((message: any) => message.type === "probe" ? resolve(message.result) : reject(new Error("Unexpected probe message")), ended => reject(new Error(`Probe stopped: ${ended.code}`)));
    child.send({ type: "probe", parent: process.pid, secretFile });
  });
  assert.notEqual(probe.uid, process.getuid?.());
  assert.ok(probe.uid >= 1001);
  assert.equal(probe.mode, 0o700);
  assert.deepEqual(probe.envKeys, ["HOME", "PATH", "TMPDIR"]);
  assert.equal(probe.secretReadable, false);
  assert.equal(probe.parentEnvironmentReadable, false);
  assert.equal(probe.ipv4, "EPERM");
  assert.equal(probe.ipv6, "EPERM");
  assert.equal(probe.unix, "ENOENT", "local sockets work while network sockets do not");
  assert.match(probe.cpu, /30\s+30\s+seconds/);
  child.kill();
  const until = Date.now() + 5000;
  while (await stat(probe.directory).then(() => true, () => false)) {
    assert.ok(Date.now() < until, "the profile directory must be removed after the uid sweep");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  for (const pid of [probe.pid, probe.child]) {
    const status = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    assert.ok(!status || /^\d+ \(.+\) Z /.test(status), "all preview processes must have stopped");
  }
});

test("the compiled pinned React artifact connects, calls a declared method and blocks self-navigation", { skip: !enabled, timeout: 40_000 }, async () => {
  const manifest: BotUiBuildManifest = { ui: { entry: "ui/index.html" }, rpc: { increment: {
    scope: "guild", effect: "write", input: { type: "object", properties: { amount: { type: "integer" } }, required: ["amount"] }, output: { type: "integer" },
  } } };
  const artifact = await buildBotUi({
    "ui/index.html": '<!doctype html><html><body><div id="root"></div><script type="module" src="./app.tsx"></script></body></html>',
    "ui/app.tsx": `import { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { bot } from "@camel/bot";
      function App() {
        const [count,setCount]=useState(0);
        return <main><output id="identity">{bot.context.user.id+":"+bot.context.guild?.id+":"+Object.isFrozen(bot.context.user)}</output>
          <output id="count">{count}</output><button id="add" onClick={async()=>setCount(await bot.call("increment",{amount:2}))}>Add</button>
          <button id="navigate" onClick={()=>{location.href="https://example.com/leak"}}>Navigate</button></main>;
      }
      createRoot(document.querySelector("#root")!).render(<App/>);`,
  }, manifest, appOrigin);
  assert.ok(artifact);
  const calls: Array<unknown> = [];
  const result = await renderUi({ ...input(), html: artifact.html, csp: artifact.csp,
    context: { ...input().context, methods: ["increment"] }, steps: [
      { type: "assert", selector: "#identity", text: "owner:guild:true" },
      { type: "click", selector: "#add" },
      { type: "assert", selector: "#count", text: "2" },
    ] }, async (method, args) => { calls.push({ method, args }); return 2; });
  assert.deepEqual(calls, [{ method: "increment", args: { amount: 2 } }]);
  assert.ok(result.assertions.every(assertion => assertion.passed), JSON.stringify(result.assertions));
  if (process.env.UI_BROWSER_SCREENSHOT) await writeFile(process.env.UI_BROWSER_SCREENSHOT, Buffer.from(result.screenshot, "base64"), { mode: 0o600 });
  await assert.rejects(renderUi({ ...input(), html: artifact.html, csp: artifact.csp,
    context: { ...input().context, methods: ["increment"] }, steps: [
      { type: "assert", selector: "#identity", text: "owner:guild:true" },
      { type: "click", selector: "#navigate" },
    ] }, async () => { throw new Error("Navigation must not make a bot call"); }), /navigate away from its preview/);
});

test("cancelling a page with an infinite script kills the browser outside its event loop", { skip: !enabled, timeout: 15_000 }, async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    await assert.rejects(renderUi(input("while(true){}"), async () => null, { signal: controller.signal }), /cancelled/);
  } finally { clearTimeout(timer); }
});
