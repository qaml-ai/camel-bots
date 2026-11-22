import { expect, it, vi } from "vitest";
import { mockApps } from "./apps";
import { load } from "./db";
import { mockMe } from "./help";

it.each([
  { progress: "todo", on: false, redirect: "none", seen: false },
  { progress: "some", on: true, redirect: "ours", seen: false },
  { progress: "done", on: true, redirect: "ours", seen: true },
])("keeps the $progress checklist when the owner checks their app", async ({ progress, on, redirect, seen }) => {
  const search = `?mock=activity&mockActivity=${progress}`;
  vi.stubGlobal("window", { location: { origin: "https://bots.example", search } });
  try {
    const state = load();
    const juniper = state.bots.find(entry => entry.bot.id === "bot_juniper")!;
    const apps = mockApps(state, async () => {}, () => juniper);
    await apps.refreshApp(juniper.bot.app!.id);
    expect(juniper.bot.app!.activity).toEqual({ on, redirect, clientSecret: on, seen });
    expect(mockMe(state).sharedActivity).toBe(true);
    window.location.search += "&mockSharedActivity=off";
    expect(mockMe(load()).sharedActivity).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});
