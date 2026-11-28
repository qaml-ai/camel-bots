import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ACTIVITY_CSP, serveWeb } from "../src/app/static.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";

const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://cdn.discordapp.com https://media.discordapp.net; connect-src 'self'; font-src 'self' data:; frame-ancestors https://discord.com https://*.discord.com https://discordsays.com https://*.discordsays.com";
const immutable = "public, max-age=31536000, immutable";
const app = "<title>App</title>", shell = "<title>Activity</title>";

async function fixture(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), "activity-static-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const dir = join(parent, "web");
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "index.html"), app);
  await writeFile(join(dir, "activity.html"), shell);
  await writeFile(join(dir, "assets", "index-abc.js"), "current()");
  const objects = new MemoryObjectStore();
  const serve = serveWeb(dir, { objects });
  const get = (path: string, method = "GET") => serve(new Request(`http://app${path}`, { method }));
  return { dir, parent, get, objects };
}

function framing(response: Response, activity: boolean) {
  assert.equal(response.headers.get("content-security-policy"), activity ? policy : null);
  assert.equal(response.headers.get("x-frame-options"), activity ? null : "DENY");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
}

function parseAssetHeaders(source: string) {
  const rules: { pattern: RegExp; directives: string[] }[] = [];
  for (const line of source.split(/\r?\n/)) {
    assert.ok(line.length < 2000, "_headers lines must be under 2000 characters");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (line !== line.trimStart()) {
      const rule = rules.at(-1);
      assert.ok(rule, `missing URL pattern before ${trimmed}`);
      rule.directives.push(trimmed);
    } else {
      const pattern = trimmed.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      rules.push({ pattern: new RegExp(`^${pattern}$`), directives: [] });
    }
  }
  assert.ok(rules.length < 100, "_headers must have fewer than 100 rules");
  return (path: string) => {
    const headers = new Headers();
    for (const rule of rules) {
      if (!rule.pattern.test(path)) continue;
      for (const directive of rule.directives) {
        if (directive.startsWith("! ")) headers.delete(directive.slice(2));
        else {
          const colon = directive.indexOf(":");
          assert.ok(colon > 0, `invalid header directive ${directive}`);
          headers.append(directive.slice(0, colon), directive.slice(colon + 1).trim());
        }
      }
    }
    return headers;
  };
}

test("Workers static asset headers match serveWeb", async t => {
  const { dir, get } = await fixture(t);
  await writeFile(join(dir, "assets", "a.js"), "appAsset()");
  await writeFile(join(dir, "assets", "x.js"), "activityAsset()");
  const headersFor = parseAssetHeaders(await readFile(new URL("../web/public/_headers", import.meta.url), "utf8"));
  const names = ["x-frame-options", "x-content-type-options", "referrer-policy"];
  const values = (headers: Headers) => names.map(name => headers.get(name));
  const strict = "strict-origin-when-cross-origin";
  const expected = {
    "/": ["DENY", "nosniff", strict],
    "/bots/x": ["DENY", "nosniff", strict],
    "/assets/a.js": ["DENY", "nosniff", strict],
    "/join/x": ["DENY", "nosniff", "no-referrer"],
    "/activity": [null, "nosniff", strict],
    "/activity/assets/x.js": [null, "nosniff", strict],
  };
  for (const [path, expectedValues] of Object.entries(expected)) {
    const headers = headersFor(path);
    assert.deepEqual(values(headers), expectedValues, path);
    assert.equal(headers.get("content-security-policy"), null, path);
    const response = await get(path);
    assert.ok(response, path);
    assert.equal(response.status, 200, path);
    assert.deepEqual(values(headers), values(response.headers), path);
  }
});

test("serveWeb hides the Workers _headers file", async t => {
  const { dir, get } = await fixture(t);
  await writeFile(join(dir, "_headers"), "/*\n  X-Frame-Options: DENY\n");
  for (const [path, method] of [["/_headers", "GET"], ["/_headers", "HEAD"], ["/%2e%2f_headers", "GET"]]) {
    const response = (await get(path, method))!;
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), method === "HEAD" ? "" : "not found");
  }
});

test("the Activity shell allows Discord to frame it and the main app denies framing", async t => {
  const { get } = await fixture(t);
  assert.equal(ACTIVITY_CSP, policy);
  for (const path of ["/activity", "/activity/"]) for (const method of ["GET", "HEAD"]) {
    const response = (await get(path, method))!;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-cache");
    framing(response, true);
    assert.equal(await response.text(), method === "HEAD" ? "" : shell);
  }
  for (const path of ["/", "/bots/b1", "/activityfoo"]) {
    const response = (await get(path))!;
    assert.equal(response.status, 200); framing(response, false);
    assert.equal(await response.text(), app);
  }
  for (const path of ["/activity/api/session", "/activity/api"]) assert.equal(await get(path), null);
  assert.equal(await get("/activity", "POST"), null);
});

test("both asset URLs serve this build and earlier builds with their own framing policy", async t => {
  const { get, objects } = await fixture(t);
  await objects.put("web-assets/index-old.js", Buffer.from("old()"));
  for (const [name, expected] of [["index-abc.js", "current()"], ["index-old.js", "old()"]]) {
    for (const prefix of ["/assets/", "/activity/assets/"]) for (const method of ["GET", "HEAD"]) {
      const response = (await get(prefix + name, method))!;
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8");
      assert.equal(response.headers.get("cache-control"), immutable);
      framing(response, prefix === "/activity/assets/");
      assert.equal(await response.text(), method === "HEAD" ? "" : expected);
    }
  }
});

test("unknown Activity paths, invalid asset names and a missing shell give uncached text", async t => {
  const { dir, get, parent } = await fixture(t);
  await writeFile(join(parent, "secret.txt"), "outside");
  await symlink(join(parent, "secret.txt"), join(dir, "assets", "linked.txt"));
  await mkdir(join(dir, "assets", "a"));
  await writeFile(join(dir, "assets", "a", "b.js"), "nested()");
  const missing = async (path: string, method = "GET") => {
    const response = (await get(path, method))!;
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    framing(response, true);
    assert.equal(await response.text(), method === "HEAD" ? "" : "not found");
  };
  // Fetch normalizes literal dot segments before serveWeb sees them. An encoded separator preserves the name for validation.
  assert.equal(new Request("http://app/activity/assets/..").url, new Request("http://app/activity/").url);
  for (const path of ["/activity/other", "/activity/bots/b1", "/activity/assets/missing.js", "/activity/assets%2f..",
    "/activity/assets%2f.", "/activity/assets/%2e%2e%2fsecret.txt", "/activity/assets/a/b.js", "/activity/assets/linked.txt",
    "/activity/assets/%", "/activity/assets/", "/activity/apifoo"]) await missing(path);
  await rm(join(dir, "activity.html"));
  await missing("/activity");
  await missing("/activity/", "HEAD");
});
