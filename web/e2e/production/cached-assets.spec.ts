import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

const returned = "/bots/b46a89c3ff7dbf0b3?installed=1&guildId=1061384544193892392";

// WebKit fetches the asset again on the fresh navigation; Chromium uses the cache repaired by fetch().
const repaired = (browser: string, status: number) => browser === "webkit" ? [status, status] : [status];

/**
 * Recovered: the page's load got the 404, the one repair (fetch with cache: "reload") got the file, and nothing got a
 * 404 after it. How many plain requests WebKit makes in between is a race, so they are not counted: a page's
 * modulepreload and its entry's import of the same file are separate requests there, and the import, issued after the
 * preload's 404, reaches the server or the cache depending on timing; when it reaches the server after the repair, the
 * next page finds the file cached and asks for nothing.
 */
function expectRecovered(state: { responses: number[]; repairs: number[] }) {
  expect(state.responses[0]).toBe(404);
  expect(state.repairs).toEqual([200]);
  expect(state.responses.slice(1)).not.toContain(404);
}

/** A real HTTP cache matters here: Playwright routing disables it, which hides the original four-hour cached 404. */
async function deployment(baseURL: string, options: {
  cacheControl?: string;
  failures?: number;
  asset?: "entry" | "stylesheet" | "dependency";
} = {}) {
  let html = await (await fetch(baseURL)).text();
  const entry = html.match(/src="(\/assets\/index-[^"]+\.js)"/)![1];
  const css = html.match(/href="(\/assets\/index-[^"]+\.css)"/)![1];
  const dependency = "/assets/startup-dependency-test.js";
  const target = options.asset === "stylesheet" ? css : options.asset === "dependency" ? dependency : entry;
  if (options.asset === "dependency") html = html.replace("</head>", `<link rel="modulepreload" href="${dependency}"></head>`);
  // `repairs`: the target's responses to fetch(..., { cache: "reload" }), which sends no-cache (also in `responses`).
  const state = { failures: options.failures ?? 1, documents: 0, responses: [] as number[], repairs: [] as number[] };
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url!, baseURL).pathname;
      const repair = path === target && request.headers["cache-control"] === "no-cache";
      if (path === target && state.failures-- > 0) {
        state.responses.push(404);
        if (repair) state.repairs.push(404);
        response.writeHead(404, { "content-type": "text/plain", "cache-control": options.cacheControl ?? "max-age=14400" });
        response.end("not found");
        return;
      }
      if (path.startsWith("/assets/")) {
        if (path === target) state.responses.push(200);
        if (repair) state.repairs.push(200);
        const upstream = path === dependency ? null : await fetch(new URL(path, baseURL));
        let body = upstream ? Buffer.from(await upstream.arrayBuffer()) : Buffer.from("export {};");
        if (options.asset === "dependency" && path === entry) body = Buffer.concat([Buffer.from(`import "${dependency}";\n`), body]);
        response.writeHead(upstream?.status ?? 200, {
          "content-type": upstream?.headers.get("content-type") ?? "text/javascript",
          "cache-control": "public, max-age=31536000, immutable",
        });
        response.end(body);
        return;
      }
      if (path === "/journey/config") {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ enabled: false }));
        return;
      }
      if (path.startsWith("/api/")) {
        response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: "signed out" }));
        return;
      }
      state.documents++;
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-cache" });
      response.end(html);
    } catch {
      response.writeHead(500, { "cache-control": "no-store" });
      response.end("test server failed");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    state,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

for (const asset of ["entry", "stylesheet", "dependency"] as const) {
  test(`a cached 404 of the ${asset} recovers without user action`, async ({ page, baseURL }) => {
    const server = await deployment(baseURL!, { asset });
    try {
      await page.goto(server.origin + returned, { waitUntil: "commit" });
      await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
      expect(page.url()).toBe(server.origin + returned);
      expectRecovered(server.state);
      expect(server.state.documents).toBe(2);
      await expect(page.locator("#startup")).toHaveCount(0);
      // A further ordinary load uses the repaired cache; there is no second automatic refresh.
      const before = [...server.state.responses];
      await page.reload();
      await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
      expect(server.state.responses).toEqual(before);
      expect(server.state.documents).toBe(3);
    } finally {
      await server.close();
    }
  });
}

test("an uncached entry 404 also recovers automatically", async ({ page, baseURL }) => {
  const server = await deployment(baseURL!, { cacheControl: "no-store" });
  try {
    await page.goto(server.origin + returned, { waitUntil: "commit" });
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    expectRecovered(server.state);
    expect(server.state.documents).toBe(2);
  } finally {
    await server.close();
  }
});

test("a continuing cached failure stops after one reload; the recovery link can repair it later", async ({ page, baseURL, browserName }) => {
  const server = await deployment(baseURL!, { failures: Infinity });
  try {
    await page.goto(server.origin + returned, { waitUntil: "commit" });
    await expect(page.getByRole("heading", { name: "Camel couldn't load" })).toBeVisible();
    expect(server.state.documents).toBe(2);
    expect(server.state.responses).toEqual([404, ...repaired(browserName, 404)]);
    // The timeout cannot cause a reload loop, even after the guard's window has elapsed.
    await page.clock.install();
    await page.clock.fastForward(61_000);
    expect(server.state.documents).toBe(2);
    server.state.failures = 0;
    await page.getByRole("link", { name: "Reload page" }).click();
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    expect(page.url()).toBe(server.origin + returned);
    expect(server.state.documents).toBe(3);
    expect(server.state.responses).toEqual([404, ...repaired(browserName, 404), ...repaired(browserName, 200)]);
  } finally {
    await server.close();
  }
});

test("unavailable session storage never turns a missing entry into a reload loop", async ({ page, baseURL, browserName }) => {
  const server = await deployment(baseURL!, { failures: Infinity });
  try {
    await page.addInitScript(() => Object.defineProperty(window, "sessionStorage", {
      get() { throw new DOMException("Storage disabled", "SecurityError"); },
    }));
    await page.goto(server.origin + returned, { waitUntil: "commit" });
    await expect(page.getByRole("heading", { name: "Camel couldn't load" })).toBeVisible();
    expect(server.state.documents).toBe(1);
    expect(server.state.responses).toEqual([404]);
    server.state.failures = 0;
    await page.getByRole("link", { name: "Reload page" }).click();
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    expect(server.state.documents).toBe(2);
    expect(server.state.responses).toEqual([404, ...repaired(browserName, 200)]);
  } finally {
    await server.close();
  }
});

test("startup shares the reload guard with lazy chunk recovery", async ({ page, baseURL }) => {
  const server = await deployment(baseURL!, { failures: Infinity });
  try {
    await page.addInitScript(() => sessionStorage.setItem("camel-bots:stale-build-reload", String(Date.now())));
    await page.goto(server.origin + returned, { waitUntil: "commit" });
    await expect(page.getByRole("heading", { name: "Camel couldn't load" })).toBeVisible();
    expect(server.state.documents).toBe(1);
    expect(server.state.responses).toEqual([404]);
  } finally {
    await server.close();
  }
});
