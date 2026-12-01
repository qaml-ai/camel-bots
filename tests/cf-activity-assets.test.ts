import assert from "node:assert/strict";
import { test } from "node:test";
import type { FetcherLike } from "../cloudflare-worker/src/gateway-protocol.ts";
import { handleWorkerRequest, serveActivityAsset } from "../cloudflare-worker/src/worker-node.ts";
import { ACTIVITY_CSP } from "../src/app/activity-csp.ts";

const origin = "https://bots.camelai.com";
const shell = "<title>Activity</title>";
const javascript = "openActivity();";
const immutable = "public, max-age=31536000, immutable";

function fixture() {
  const requests: Request[] = [];
  const assets: FetcherLike = {
    async fetch(input, init) {
      const request = input instanceof Request ? input : new Request(input, init);
      requests.push(request);
      switch (new URL(request.url).pathname) {
        case "/activity":
          return new Response(shell, {
            headers: { "content-type": "text/html", "cache-control": "no-cache", "x-frame-options": "DENY" },
          });
        case "/assets/x.js":
          return new Response(javascript, {
            headers: { "content-type": "text/javascript", "cache-control": immutable, etag: '"x"' },
          });
        case "/assets/help.html":
          return new Response("<title>Help</title>", { headers: { "content-type": "text/html" } });
        case "/assets/redirect.js":
          return Response.redirect(origin + "/assets/x.js");
        case "/assets/unavailable.js":
          return new Response("gone", { status: 404 });
        default:
          return new Response("<title>SPA</title>", { headers: { "content-type": "text/html; charset=utf-8" } });
      }
    },
  };
  const serve = (path: string, method = "GET") => serveActivityAsset(new Request(origin + path, { method }), assets);
  return { assets, requests, serve };
}

function assertActivity(response: Response | null, status: number): asserts response is Response {
  assert.ok(response);
  assert.equal(response.status, status);
  assert.equal(response.headers.get("content-security-policy"), ACTIVITY_CSP);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), null);
}

async function assertMissing(response: Response | null, method = "GET") {
  assertActivity(response, 404);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("location"), null);
  assert.equal(await response.text(), method === "HEAD" ? "" : "not found");
}

test("both Activity shell URLs use the asset server's extensionless Activity page", async () => {
  const { requests, serve } = fixture();
  for (const path of ["/activity", "/activity/"]) {
    const response = await serve(path);
    assertActivity(response, 200);
    assert.equal(response.headers.get("content-type"), "text/html");
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.equal(await response.text(), shell);
  }
  assert.deepEqual(requests.map(request => request.url), [origin + "/activity", origin + "/activity"]);
});

test("the Activity decodes asset names and keeps the asset server's headers", async () => {
  const { requests, serve } = fixture();
  for (const path of ["/activity/assets/x.js", "/activity/assets/%78.js"]) {
    const response = await serve(path);
    assertActivity(response, 200);
    assert.equal(response.headers.get("content-type"), "text/javascript");
    assert.equal(response.headers.get("cache-control"), immutable);
    assert.equal(response.headers.get("etag"), '"x"');
    assert.equal(await response.text(), javascript);
  }
  assert.deepEqual(requests.map(request => request.url), [origin + "/assets/x.js", origin + "/assets/x.js"]);

  const html = await serve("/activity/assets/help.html");
  assertActivity(html, 200);
  assert.equal(await html.text(), "<title>Help</title>");
});

test("missing assets, SPA HTML for scripts and redirects give an uncached Activity 404", async () => {
  const { requests, serve } = fixture();
  for (const name of ["missing.js", "unavailable.js", "redirect.js"]) {
    await assertMissing(await serve("/activity/assets/" + name));
  }
  assert.deepEqual(requests.map(request => request.redirect), ["manual", "manual", "manual"]);
});

test("unknown Activity paths and invalid asset names never fetch an asset", async () => {
  const { assets, requests, serve } = fixture();
  for (const path of ["/activity/nope", "/activity/assets/a%2Fb", "/activity/assets/%zz",
    "/activity%2fassets/%zz", "/activity/assets%2f..", "/activity/assets%2f."]) {
    await assertMissing(await serve(path));
  }
  for (const path of ["/activity/assets/..", "/activity/assets/%2e%2e"]) {
    // Node normalizes these to /activity/ at construction. Supply the original URL to exercise validation.
    const request = new Request(origin + path);
    assert.equal(request.url, origin + "/activity/");
    Object.defineProperty(request, "url", { value: origin + path });
    await assertMissing(await serveActivityAsset(request, assets));
  }
  assert.deepEqual(requests, []);
});

test("methods, API routes and paths outside the Activity fall through", async () => {
  const { requests, serve } = fixture();
  assert.equal(await serve("/activity", "POST"), null);
  for (const path of ["/activity/api", "/activity/api/x", "/activity/api/%zz", "/activity-other/%zz", "/dashboard"]) {
    assert.equal(await serve(path), null);
  }
  assert.deepEqual(requests, []);
});

test("HEAD forwards the method and drops all response bodies", async () => {
  const { requests, serve } = fixture();
  for (const path of ["/activity/", "/activity/assets/x.js"]) {
    const response = await serve(path, "HEAD");
    assertActivity(response, 200);
    assert.equal(response.body, null);
  }
  await assertMissing(await serve("/activity/nope", "HEAD"), "HEAD");
  assert.deepEqual(requests.map(request => request.method), ["HEAD", "HEAD"]);
});

test("the Worker serves Activity assets before the SPA fallback", async () => {
  const { assets, requests } = fixture();
  const env = { ASSETS: assets };
  const response = await handleWorkerRequest(new Request(origin + "/activity/assets/x.js"), env);
  assertActivity(response, 200);
  assert.equal(await response.text(), javascript);
  await assertMissing(await handleWorkerRequest(new Request(origin + "/activity/nope"), env));

  const spa = await handleWorkerRequest(new Request(origin + "/dashboard"), env);
  assert.equal(await spa.text(), "<title>SPA</title>");
  assert.deepEqual(requests.map(request => request.url), [origin + "/assets/x.js", origin + "/dashboard"]);
});
