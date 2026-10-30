import { afterEach, expect, it, vi } from "vitest";
import { realApi } from "./real";
import { ApiError } from "./types";

vi.mock("@/lib/bot-journey", () => ({ flushBotJourney: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it("sends a buy DM with the normal POST auth and headers and keeps it alive as Discord opens", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
  vi.stubGlobal("fetch", fetch);
  await realApi.buyDm("plan");
  expect(fetch).toHaveBeenCalledWith("/api/me/buy-dm", expect.objectContaining({
    method: "POST", credentials: "same-origin", keepalive: true,
    headers: { "X-Requested-With": "fetch", "Content-Type": "application/json" }, body: JSON.stringify({ product: "plan" }),
  }));
});

it("preserves dm_closed so the dialog can fall back to the store", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: "dm_closed", message: "camelBot couldn't message you." } }), { status: 409 })));
  await expect(realApi.buyDm("pack500")).rejects.toEqual(new ApiError(409, "dm_closed", "camelBot couldn't message you."));
});

it("reads the prefetched buy link and allows null when DMs are unavailable", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ url: "https://discord.com/channels/@me/1000000000000000009" })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ url: null })));
  vi.stubGlobal("fetch", fetch);
  expect(await realApi.buyLink()).toEqual({ url: "https://discord.com/channels/@me/1000000000000000009" });
  expect(await realApi.buyLink()).toEqual({ url: null });
  expect(fetch).toHaveBeenCalledWith("/api/me/buy-link", expect.objectContaining({ method: "GET" }));
});
