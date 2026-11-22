import { expect, it, vi } from "vitest";
import { mockApps } from "./apps";
import { load } from "./db";
import { mockMe } from "./help";

it.each(["todo", "on", "redirect", "secret", "some", "done"])("seeds %s and reads the portal again on refresh", async progress => {
  const search = `?mock=activity&mockActivity=${progress}`;
  vi.stubGlobal("window", { location: { origin: "https://bots.example", search } });
  try {
    const state = load();
    const juniper = state.bots.find(entry => entry.bot.id === "bot_juniper")!;
    const apps = mockApps(state, async () => {}, () => juniper);
    const app = juniper.bot.app!;
    const complete = progress === "some" || progress === "done";
    const clientSecret = complete || progress === "secret";
    const redirected = complete || progress === "redirect";
    expect(app.activity).toEqual({ on: redirected || progress === "on", redirect: redirected ? "ours" : "none", clientSecret, seen: progress === "done" });
    await apps.refreshApp(app.id);
    expect(juniper.bot.app!.activity).toEqual({ on: true, redirect: clientSecret || redirected ? "ours" : "none", clientSecret, seen: progress === "done" });
    expect(mockMe(state).sharedActivity).toBe(true);
    window.location.search += "&mockSharedActivity=off";
    expect(mockMe(load()).sharedActivity).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});
