import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

const title = "Your bots can have dashboards now";
const dialog = (page: Page) => page.getByRole("dialog", { name: title });
const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const told = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}").announcement?.actions ?? []);
const turns = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}").chat?.length ?? 0);
const bars = (page: Page) => page.getByRole("region", { name: /Your bots can talk in voice chat now|Invite friends, get .* free credits|Post videos, get 5 times the free AI/, includeHidden: true });

const open = async (page: Page) => {
  await page.clock.install({ time: "2026-11-12T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/?mock=seeded&fast&mockAnnouncement=dashboards");
  // It opens after the chat settles, a 700 ms wait, its code and the server's claim: slower than 5 s on a busy machine.
  await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => told(page)).toEqual(["shown"]);
};

test("the window shows once in the chat, with no announcement bar, and Escape closes it across a reload", async ({ page }) => {
  await open(page);
  await expect(bars(page)).toHaveCount(0);
  // /api/me leaves it out as soon as it shows. The window can still be dismissed.
  expect((await page.evaluate(() => (window as unknown as MockWindow).api.me()))?.announcements).not.toContain("dashboards-2026-11");
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(() => told(page)).toEqual(["shown", "dismissed"]);
  await expect(bars(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual(["shown", "dismissed"]);
});

for (const way of ["Close", "outside"] as const) {
  test(`${way} dismisses the window`, async ({ page }) => {
    await open(page);
    if (way === "Close") await dialog(page).getByRole("button", { name: "Close", exact: true }).click();
    else await page.mouse.click(8, 8);
    await expect(dialog(page)).toHaveCount(0);
    await expect.poll(() => told(page)).toEqual(["shown", "dismissed"]);
  });
}

test("Show me opens the panel bot's Dashboard side and start card without composing or sending a message", async ({ page }) => {
  await open(page);
  const before = await turns(page);
  await dialog(page).getByRole("button", { name: "Show me", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  const preview = page.getByRole("region", { name: "penny's dashboard", exact: true });
  await expect(preview).toBeVisible();
  await expect(preview.getByRole("navigation", { name: "Preview" }).getByRole("button", { name: /^Dashboard/ })).toHaveAttribute("aria-current", "page");
  await expect(preview.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  await expect(box(page)).toHaveValue("");
  await expect(page.locator("[data-chat-status]")).toHaveAttribute("data-chat-status", "ready");
  expect(await turns(page)).toBe(before);
  await expect.poll(() => told(page)).toEqual(["shown", "tried"]);
  await expect(bars(page)).toHaveCount(0);
});

test("a reload without closing still consumes the one showing", async ({ page }) => {
  await open(page);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual(["shown"]);
});


test("below 900 px, Show me opens the Dashboard side over the chat", async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 900 });
  await open(page);
  await dialog(page).getByRole("button", { name: "Show me", exact: true }).click();
  const preview = page.getByRole("region", { name: "penny's dashboard", exact: true });
  await expect(preview.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  expect(await preview.evaluate(element => getComputedStyle(element).position)).toBe("fixed");
  await expect(preview.getByRole("button", { name: "Back to the chat" })).toBeVisible();
});

test("the usual mock account doesn't get the window", async ({ page }) => {
  await page.clock.install({ time: "2026-11-12T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual([]);
});

type Probe = MockWindow & { claims: number; eligible: boolean; waiting: boolean; meReads: number; releaseClaim?: () => void };
type Case = "delay" | "false" | "400" | "lost answer" | "ineligible" | "kickoff" | "waiting";

/** Change the mock before React reads it, so the first settled chat is the moment under test. */
const instrument = (page: Page, scenario: Case) => page.addInitScript((scenario: Case) => {
  const probe = window as unknown as Probe;
  probe.claims = 0;
  probe.meReads = 0;
  probe.eligible = scenario !== "ineligible";
  probe.waiting = scenario === "waiting";
  if (scenario === "kickoff") sessionStorage.setItem("camel-bots:kickoff:bot_mochi", "");
  let api: MockWindow["api"];
  Object.defineProperty(window, "api", {
    configurable: true,
    get: () => api,
    set(value: MockWindow["api"]) {
      api = value;
      const me = api.me;
      api.me = async () => {
        probe.meReads++;
        const person = await me();
        return person && { ...person, referrals: true, announcements: [
          ...person.announcements.filter(id => id !== "dashboards-2026-11" && id !== "invite-2026-10"),
          ...(probe.eligible ? ["dashboards-2026-11" as const] : []), "invite-2026-10",
        ] };
      };
      const announcement = api.announcement;
      api.announcement = async (id, action) => {
        if (id !== "dashboards-2026-11" || action !== "shown") return announcement(id, action);
        probe.claims++;
        if (scenario === "delay") await new Promise<void>(resolve => { probe.releaseClaim = resolve; });
        if (scenario === "false") return { recorded: false };
        if (scenario === "400") throw Object.assign(new Error("Unknown announcement"), { status: 400 });
        const result = await announcement(id, action);
        if (scenario === "lost answer") throw new Error("Connection lost after recording");
        return result;
      };
      if (scenario === "waiting") {
        const builder = api.builder;
        api.builder = async () => {
          const chat = await builder();
          let before: ReturnType<typeof chat.getSnapshot> | undefined;
          let after = chat.getSnapshot();
          return { ...chat, getSnapshot() {
            const current = chat.getSnapshot();
            if (!probe.waiting) return current;
            if (current !== before) {
              before = current;
              after = { ...current, status: "ready", messages: [...current.messages, {
                id: "waiting", role: "assistant", createdAt: Date.now(), streaming: false,
                parts: [{ type: "tool", id: "question", name: "ask_user", args: { questions: [{ question: "Which bot?", options: [{ label: "mochi" }, { label: "penny" }] }] }, state: "input_required",
                  input: { id: "input", agent: "builder", requestId: "request", toolCallId: "question", kind: "form", message: "Which bot?", detail: {}, responders: {}, state: "pending", createdAt: 0, expiresAt: 0, answering: false } }],
              }] };
            }
            return after;
          } };
        };
      }
    },
  });
}, scenario);

const firstChat = async (page: Page) => {
  await page.clock.install({ time: "2026-11-12T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/?mock=seeded&fast&mockAnnouncement=dashboards", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
};
const remount = async (page: Page) => {
  const rail = page.getByRole("navigation", { name: "camel-builder and your bots" });
  await rail.getByRole("link", { name: /^mochi,/ }).click();
  await rail.getByRole("link", { name: "camel-builder, make and change your bots", exact: true }).click();
  await expect(box(page)).toBeVisible();
};
const releasedBar = async (page: Page) => {
  await page.getByRole("button", { name: /Pick a bot to test/ }).click();
  await page.getByRole("menuitem", { name: /mochi/ }).click();
  await expect(page.getByRole("region", { name: /Invite friends, get .* free credits/ })).toBeVisible();
};

test("the window waits for its shown claim to be recorded", async ({ page }) => {
  await instrument(page, "delay");
  await firstChat(page);
  await expect.poll(() => page.evaluate(() => (window as unknown as Probe).claims)).toBe(1);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual([]);
  await page.evaluate(() => (window as unknown as Probe).releaseClaim!());
  await expect(dialog(page)).toBeVisible();
  expect(await told(page)).toEqual(["shown"]);
});

for (const scenario of ["false", "400", "lost answer"] as const) {
  test(`${scenario}: no window or retry on this load, and bars are released`, async ({ page }) => {
    await instrument(page, scenario);
    await firstChat(page);
    await expect.poll(() => page.evaluate(() => (window as unknown as Probe).claims)).toBe(1);
    await page.clock.runFor(1200);
    await expect(dialog(page)).toHaveCount(0);
    await releasedBar(page);
    await remount(page);
    await page.clock.runFor(1200);
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as Probe).claims)).toBe(1);
  });
}

test("a first ineligible open stays declined when /api/me later offers the window", async ({ page }) => {
  await instrument(page, "ineligible");
  await firstChat(page);
  await page.clock.runFor(1200);
  await releasedBar(page);
  const reads = await page.evaluate(() => { const probe = window as unknown as Probe; probe.eligible = true; return probe.meReads; });
  await page.clock.runFor(6 * 60_000);
  await remount(page);
  await expect.poll(() => page.evaluate(() => (window as unknown as Probe).meReads)).toBeGreaterThan(reads);
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as Probe).claims)).toBe(0);
});

for (const scenario of ["kickoff", "waiting"] as const) {
  test(`${scenario} at first chat open declines the load, even after it clears`, async ({ page }) => {
    await instrument(page, scenario);
    await firstChat(page);
    await page.clock.runFor(1200);
    await expect(dialog(page)).toHaveCount(0);
    await page.evaluate(() => {
      sessionStorage.removeItem("camel-bots:kickoff:bot_mochi");
      (window as unknown as Probe).waiting = false;
    });
    await remount(page);
    await page.clock.runFor(1200);
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as Probe).claims)).toBe(0);
    await releasedBar(page);
  });
}

test("a fix request taken on the first mount declines the load even if its generated text is cleared", async ({ page }) => {
  await page.clock.install({ time: "2026-11-12T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockAnnouncement=dashboards");
  await page.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  await expect(box(page)).toHaveValue("@mochi the roll command is failing, can you fix it?");
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  await box(page).fill("");
  await remount(page);
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual([]);
});

test("a failed optional chunk preserves the chat and typed draft, without shown or a reload", async ({ page }) => {
  let fail!: () => void;
  let documents = 0;
  page.on("request", request => { if (request.resourceType() === "document" && request.frame() === page.mainFrame()) documents++; });
  await page.route(/\/assets\/dashboards-window-[^/]+\.js$/, async route => {
    await new Promise<void>(resolve => { fail = resolve; });
    await route.abort();
  });
  await firstChat(page);
  await expect.poll(() => !!fail).toBe(true);
  await box(page).fill("Keep this draft while the window loads");
  fail();
  await page.clock.runFor(1200);
  await expect(box(page)).toHaveValue("Keep this draft while the window loads");
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual([]);
  expect(documents).toBe(1);
  expect(new URL(page.url()).searchParams.has("_fresh")).toBe(false);
});

test("the mock records only one of two concurrent shown claims", async ({ page }) => {
  await page.clock.install({ time: "2026-11-12T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockAnnouncement=dashboards");
  await expect(page.getByRole("button", { name: "Build mochi in the chat" })).toBeVisible();
  const claims = await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    return Promise.all([api.announcement("dashboards-2026-11", "shown"), api.announcement("dashboards-2026-11", "shown")]);
  });
  expect(claims.map(result => result.recorded).sort()).toEqual([false, true]);
  expect(await told(page)).toEqual(["shown"]);
});
