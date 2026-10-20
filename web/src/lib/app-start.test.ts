import { describe, expect, it } from "vitest";
import type { AppPage } from "@shared/app-start";
import type { AppErrorReport } from "@/api/types";
import { tellBooted, tellPageError } from "./app-start";

const memory = () => {
  const items = new Map<string, string>();
  return { items, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("telling the server the app started", () => {
  it("sends the page once, and remembers it in this browser once the server took it", async () => {
    const sent: AppPage[] = [];
    const storage = memory();
    const send = async (page: AppPage) => void sent.push(page);
    expect(tellBooted("u1", send, { pathname: "/new" }, storage)).toBe(true);
    // The same page load again (a re-render, the next page): nothing more.
    expect(tellBooted("u1", send, { pathname: "/" }, storage)).toBe(false);
    await settle();
    expect(sent).toEqual(["new"]);
    expect(storage.items.get("camel-bots:booted:u1")).toBe("1");
  });

  it("doesn't send it again from a browser that sent it before", () => {
    const sent: AppPage[] = [];
    const storage = memory();
    storage.setItem("camel-bots:booted:u2", "1");
    expect(tellBooted("u2", async (page) => void sent.push(page), { pathname: "/" }, storage)).toBe(false);
    expect(sent).toEqual([]);
  });

  it("a failed send isn't remembered, and storage that's off doesn't stop it", async () => {
    const storage = memory();
    expect(tellBooted("u3", () => Promise.reject(new Error("offline")), { pathname: "/bots/b1" }, storage)).toBe(true);
    await settle();
    expect(storage.items.size).toBe(0);
    const denied = () => {
      throw new Error("Storage disabled");
    };
    const sent: AppPage[] = [];
    expect(tellBooted("u4", async (page) => void sent.push(page), { pathname: "/bots/b1" }, { getItem: denied, setItem: denied })).toBe(true);
    await settle();
    expect(sent).toEqual(["bot"]);
  });
});

describe("telling the server a page failed", () => {
  it("sends each message once, cut short, a few a page load at most", () => {
    const sent: AppErrorReport[] = [];
    const send = async (report: AppErrorReport) => void sent.push(report);
    expect(tellPageError(new Error("x is not a function"), send, { pathname: "/new" })).toBe(true);
    expect(tellPageError(new Error("x is not a function"), send, { pathname: "/new" })).toBe(false);
    expect(tellPageError(new TypeError("Importing a module script failed."), send, { pathname: "/bots/b1" })).toBe(true);
    expect(tellPageError(new Error("y".repeat(300)), send, { pathname: "/apps/new" })).toBe(true);
    expect(tellPageError(new Error("a fourth"), send, { pathname: "/" })).toBe(false);
    expect(sent).toEqual([
      { stage: "render", reason: "error", page: "new", error: "x is not a function" },
      { stage: "render", reason: "stale", page: "bot", error: "Importing a module script failed." },
      { stage: "render", reason: "error", page: "other", error: "y".repeat(200) },
    ]);
  });
});
