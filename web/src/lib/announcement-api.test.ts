import { afterEach, expect, it, vi } from "vitest";
import { realApi } from "@/api/real";
import { DASHBOARDS_ANNOUNCEMENT } from "@shared/announcements";

vi.mock("@/lib/bot-journey", () => ({ flushBotJourney: async () => {} }));

afterEach(() => vi.unstubAllGlobals());

it("reads the claim response and keeps closing actions alive when the page leaves", async () => {
  const fetch = vi.fn(async () => Response.json({ recorded: true }));
  vi.stubGlobal("fetch", fetch);
  for (const action of ["shown", "tried", "dismissed"] as const) {
    expect(await realApi.announcement(DASHBOARDS_ANNOUNCEMENT, action)).toEqual({ recorded: true });
    expect(fetch).toHaveBeenLastCalledWith("/api/me/announcement", expect.objectContaining({
      method: "POST", keepalive: action !== "shown", body: JSON.stringify({ announcement: DASHBOARDS_ANNOUNCEMENT, action }),
    }));
  }
});

it("never invents a claim from an older node's empty or 400 response", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ error: "Unknown announcement" }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ recorded: false }));
  vi.stubGlobal("fetch", fetch);
  await expect(realApi.announcement(DASHBOARDS_ANNOUNCEMENT, "shown")).rejects.toThrow();
  await expect(realApi.announcement(DASHBOARDS_ANNOUNCEMENT, "shown")).rejects.toMatchObject({ status: 400 });
  expect(await realApi.announcement(DASHBOARDS_ANNOUNCEMENT, "shown")).toEqual({ recorded: false });
});
