import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publishAssets, serveWeb } from "../src/app/static.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";

test("the web app: files, the SPA fallback, and never the server's own paths", async () => {
  // The web dir and a file beside it, in a directory of this test's own (CI runners share /tmp as different users).
  const outside = await mkdtemp(join(tmpdir(), "static-"));
  const dir = join(outside, "web");
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "index.html"), "<!doctype html><title>app</title>");
  await writeFile(join(dir, "assets", "index-abc.js"), "console.log(1)");
  await writeFile(join(outside, "secret.txt"), "no");
  const serve = serveWeb(dir);
  const get = (path: string, method = "GET") => serve(new Request(`http://app${path}`, { method }));

  const asset = await get("/assets/index-abc.js");
  assert.equal(asset?.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.match(asset?.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(await asset?.text(), "console.log(1)");

  for (const path of ["/", "/bots/b123", "/new?x=1"]) {
    const page = await get(path);
    assert.equal(page?.status, 200);
    assert.equal(page?.headers.get("cache-control"), "no-cache");
    assert.match(await page!.text(), /<title>app/);
  }
  // A file that isn't there (another build's, during a rolling deploy): a 404 nobody keeps.
  const missing = await get("/assets/missing.js");
  assert.deepEqual([missing?.status, missing?.headers.get("cache-control")], [404, "no-store"]);
  for (const path of ["/api/me", "/auth/discord", "/builder/mcp", "/interactions", "/healthz", "/internal/x"]) assert.equal(await get(path), null);
  assert.equal(await get("/", "POST"), null);
  assert.equal(await get("/..%2fsecret.txt"), null);
  assert.equal(await (await get("/", "HEAD"))?.text(), "");
});

test("a node that isn't production's answers the icons with the blue ones; production's, with its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "web-"));
  await writeFile(join(dir, "index.html"), "<!doctype html><title>app</title>");
  const icons = ["/favicon.svg", "/favicon-32.png", "/apple-touch-icon.png"];
  const staged = (path: string) => path.replace(/\.(svg|png)$/, "-staging.$1");
  for (const path of icons) {
    await writeFile(join(dir, path), `prod ${path}`);
    await writeFile(join(dir, staged(path)), `staging ${path}`);
  }
  const production = serveWeb(dir), staging = serveWeb(dir, { staging: true });

  for (const path of icons) {
    const [mine, theirs] = [await production(new Request(`http://app${path}`)), await staging(new Request(`http://app${path}`))];
    assert.equal(await mine?.text(), `prod ${path}`);
    assert.equal(await theirs?.text(), `staging ${path}`);
    for (const header of ["content-type", "cache-control"]) assert.equal(theirs?.headers.get(header), mine?.headers.get(header));
    assert.equal(theirs?.headers.get("cache-control"), "no-cache");
  }
  assert.equal((await staging(new Request("http://app/favicon.svg")))?.headers.get("content-type"), "image/svg+xml");
  assert.equal((await staging(new Request("http://app/favicon-32.png")))?.headers.get("content-type"), "image/png");
  // The page itself is the same.
  assert.match(await (await staging(new Request("http://app/")))!.text(), /<title>app/);
});

test("every build's code files stay reachable: kept in the object store as a node starts, and read from there", async () => {
  const objects = new MemoryObjectStore();
  const build = async (files: Record<string, string>) => {
    const dir = await mkdtemp(join(tmpdir(), "web-"));
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "index.html"), "<!doctype html>");
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, "assets", name), content);
    return dir;
  };
  const old = await build({ "add-to-discord-OLD.js": "old()", "index-OLD.js": "1" });
  const next = await build({ "add-to-discord-NEW.js": "next()", "index-NEW.js": "2" });
  assert.deepEqual(await publishAssets(old, objects), { added: 2, removed: 0 });
  assert.deepEqual(await publishAssets(next, objects), { added: 2, removed: 0 });
  // Started again: nothing to add.
  assert.deepEqual(await publishAssets(next, objects), { added: 0, removed: 0 });

  // A node of the new build answers for the old build's file (a page loaded before the deploy), and the other way.
  const fromNew = await serveWeb(next, { objects })(new Request("http://app/assets/add-to-discord-OLD.js"));
  assert.equal(fromNew?.status, 200);
  assert.equal(await fromNew?.text(), "old()");
  assert.match(fromNew?.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(fromNew?.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(await (await serveWeb(old, { objects })(new Request("http://app/assets/add-to-discord-NEW.js")))?.text(), "next()");
  // Nobody's: a 404 nobody keeps; and nothing outside /assets comes from there.
  assert.equal((await serveWeb(next, { objects })(new Request("http://app/assets/gone.js")))?.status, 404);
  assert.equal((await serveWeb(next, { objects })(new Request("http://app/assets/../index-OLD.js")))?.status, 404);

  // A build not deployed for a month: its files go; the current one's stay.
  assert.deepEqual(await publishAssets(next, objects, Date.now() + 31 * 24 * 3600_000), { added: 2, removed: 2 });
  assert.deepEqual([...objects.objects.keys()].sort(), ["web-assets/add-to-discord-NEW.js", "web-assets/index-NEW.js"]);
});
