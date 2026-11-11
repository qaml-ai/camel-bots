import { afterEach, expect, it, vi } from "vitest";
import { realApi } from "@/api/real";
import { QueryClient } from "@tanstack/react-query";
import { keys } from "@/api/queries";
import { DASHBOARDS_ANNOUNCEMENT, INVITE_ANNOUNCEMENT } from "@shared/announcements";

vi.mock("@/lib/bot-journey", () => ({ flushBotJourney: async () => {} }));
vi.mock("@/api", async () => ({ api: (await import("@/api/real")).realApi }));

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
  expect(await realApi.announcement(DASHBOARDS_ANNOUNCEMENT, "shown")).toEqual({ recorded: false });
  await expect(realApi.announcement(DASHBOARDS_ANNOUNCEMENT, "shown")).rejects.toMatchObject({ status: 400 });
  expect(await realApi.announcement(DASHBOARDS_ANNOUNCEMENT, "shown")).toEqual({ recorded: false });
});

for (const action of ["tried", "dismissed"] as const) {
  it(`refreshes /api/me after a bar's ${action} gets an older node's 204`, async () => {
    const { tell } = await import("./announcement-state");
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries").mockResolvedValue(undefined);
    tell(client, INVITE_ANNOUNCEMENT, action);
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.me }));
    expect(fetch).toHaveBeenCalledOnce();
    client.clear();
  });
}
