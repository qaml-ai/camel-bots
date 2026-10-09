import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serveWeb } from "../src/app/static.ts";

test("the web app: files, the SPA fallback, and never the server's own paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "web-"));
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "index.html"), "<!doctype html><title>app</title>");
  await writeFile(join(dir, "assets", "index-abc.js"), "console.log(1)");
  await writeFile(join(tmpdir(), "secret.txt"), "no");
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
