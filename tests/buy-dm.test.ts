// The phone paywall's DM link and one-product buy message. No database or Discord connection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { buyDmText, parseCreditSkus, premiumButton, storeUrl, type PaidCredits } from "../src/app/credit-skus.ts";
import { ComponentType } from "../src/discord/api.ts";
import { DiscordApiError, type DiscordRest, type RequestOptions } from "../src/discord/rest.ts";
import type { CreditProduct } from "../src/shared/paywall.ts";

const APP = "100000000000000777";
const USER = "100000000000000001";
const DM = "100000000000000009";
const SKUS = parseCreditSkus("pack500:100000000000000501,pack1000:100000000000000502,pack2500:100000000000000503,plan:100000000000000504")!;
const paidCredits: PaidCredits = { skus: SKUS, applicationId: APP, wallet: async () => ({ credits: 0, plan: null }), spend: async () => false };
const refused = (status: number, code: number) => new DiscordApiError("POST", "/channels/dm/messages", status, { code, message: "refused" });

function api(options: { paid?: boolean; rest?: boolean; post?: (path: string, options: RequestOptions) => unknown } = {}) {
  let user: string | null = USER;
  const calls: Array<{ path: string; body: unknown }> = [];
  const rest = { post: async (path: string, request: RequestOptions) => {
    calls.push({ path, body: request.body });
    if (options.post) return options.post(path, request);
    return { id: DM };
  } } as unknown as DiscordRest;
  const handle = createApi({
    auth: { session: async () => user ? { user: { id: user, name: "Ana" } } : null },
    bots: {}, ideas: {}, directory: {}, publicUrl: "https://bots.example", discord: { clientId: APP, clientSecret: "unused" },
    ...(options.paid !== false ? { paidCredits } : {}), ...(options.rest !== false ? { buyRest: rest } : {}),
  } as unknown as ApiConfig);
  const request = async (method: string, path: string, data?: unknown) => {
    const response = await handle(new Request(`https://bots.example/api/me/${path}`, {
      method, headers: { origin: "https://bots.example", "x-requested-with": "fetch", "content-type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    }));
    assert.ok(response);
    return response;
  };
  return { calls, request, as: (id: string | null) => { user = id; } };
}

test("buy-link opens their DM without posting a message", async () => {
  const w = api();
  const response = await w.request("GET", "buy-link");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { url: `https://discord.com/channels/@me/${DM}` });
  assert.deepEqual(w.calls, [{ path: "/users/@me/channels", body: { recipient_id: USER } }]);
});

test("buy-link is null while credits or the shared REST client are absent", async () => {
  for (const options of [{ paid: false }, { rest: false }]) {
    const w = api(options);
    const response = await w.request("GET", "buy-link");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { url: null });
    assert.equal(w.calls.length, 0);
  }
});

test("buy-link never fails the page when Discord refuses or cannot be reached, and logs no error contents", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => logged.push(line));
  for (const error of [refused(403, 50007), new Error("private error contents")]) {
    const w = api({ post: () => { throw error; } });
    const response = await w.request("GET", "buy-link");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { url: null });
    assert.equal(w.calls.length, 1);
  }
  assert.equal(logged.length, 2);
  assert.ok(logged.every(line => JSON.parse(line).type === "buy_dm_failed"));
  assert.ok(logged.every(line => !line.includes("private error contents")));
});

for (const [product, name] of Object.entries({ pack500: "500 credits", pack1000: "1,000 credits", pack2500: "2,500 credits", plan: "camelBot Plus" }) as Array<[CreditProduct, string]>) {
  test(`buy-dm sends only ${name}'s button and the exact words`, async () => {
    const w = api();
    const response = await w.request("POST", "buy-dm", { product });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    const content = `Here's your buy button for **${name}**. Tap it to pay in Discord.`;
    assert.equal(buyDmText(product), content);
    assert.deepEqual(w.calls, [
      { path: "/users/@me/channels", body: { recipient_id: USER } },
      { path: `/channels/${DM}/messages`, body: { content, flags: 4, allowed_mentions: { parse: [] },
        components: [{ type: ComponentType.ACTION_ROW, components: [premiumButton(SKUS.sku[product])] }] } },
    ]);
  });
}

test("buy-dm resends refused buttons as the words and that product's store link", async (t) => {
  t.mock.method(console, "error", () => {});
  let sends = 0;
  const w = api({ post: (path) => {
    if (path.endsWith("/messages") && ++sends === 1) throw refused(400, 50035);
    return { id: DM };
  } });
  assert.equal((await w.request("POST", "buy-dm", { product: "pack1000" })).status, 200);
  assert.equal(w.calls.length, 3);
  assert.deepEqual(w.calls[2], { path: `/channels/${DM}/messages`, body: {
    content: `${buyDmText("pack1000")}\n\nBuy it in camelBot's store: ${storeUrl(APP, SKUS.sku.pack1000)}`,
    flags: 4, allowed_mentions: { parse: [] },
  } });
});

test("buy-dm maps unreachable DMs to 409 dm_closed, without retrying or falling back", async () => {
  for (const code of [50007, 50278]) {
    for (const failOpen of [true, false]) {
      const w = api({ post: path => {
        if (failOpen || path.endsWith("/messages")) throw refused(403, code);
        return { id: DM };
      } });
      const response = await w.request("POST", "buy-dm", { product: "plan" });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error.code, "dm_closed");
      assert.equal(w.calls.length, failOpen ? 1 : 2);
    }
  }
});

test("buy-dm checks the product and both routes require sign-in", async () => {
  const w = api();
  for (const data of [{ product: "pack1" }, {}, { product: 500 }]) {
    assert.equal((await w.request("POST", "buy-dm", data)).status, 400);
  }
  w.as(null);
  assert.equal((await w.request("GET", "buy-link")).status, 401);
  assert.equal((await w.request("POST", "buy-dm", { product: "pack500" })).status, 401);
  assert.equal(w.calls.length, 0);
});

test("buy-dm answers 503 credits_unavailable while paid credits or shared REST are absent", async () => {
  for (const options of [{ paid: false }, { rest: false }]) {
    const w = api(options);
    const response = await w.request("POST", "buy-dm", { product: "pack500" });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "credits_unavailable");
    assert.equal(w.calls.length, 0);
  }
});

test("buy-dm logs other Discord failures and lets the API handle them", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => logged.push(line));
  const w = api({ post: () => { throw refused(503, 0); } });
  const response = await w.request("POST", "buy-dm", { product: "pack500" });
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error.code, "internal");
  assert.equal(logged.filter(line => JSON.parse(line).type === "buy_dm_failed").length, 1);
  assert.equal(w.calls.length, 1);
});

test("buy-dm's seventh send in a minute is 429, per account, and the next minute has room", async (t) => {
  let now = Date.UTC(2026, 9, 30, 12);
  t.mock.method(Date, "now", () => now);
  const w = api();
  for (let i = 0; i < 6; i++) assert.equal((await w.request("POST", "buy-dm", { product: "pack500" })).status, 200);
  const response = await w.request("POST", "buy-dm", { product: "pack500" });
  assert.equal(response.status, 429);
  const error = (await response.json()).error;
  assert.equal(error.code, "rate_limited");
  assert.equal(error.message, "Too many at once. Try again in a minute.");
  assert.ok(Number(response.headers.get("retry-after")) > 0);
  assert.equal(w.calls.length, 12);
  w.as("100000000000000002");
  assert.equal((await w.request("POST", "buy-dm", { product: "plan" })).status, 200);
  w.as(USER);
  now += 60_000;
  assert.equal((await w.request("POST", "buy-dm", { product: "pack500" })).status, 200);
});
