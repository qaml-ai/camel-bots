import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/** No AI notification arrives: the row reads its own brief, and Stop must never target the shared agent. */
const instrument = (page: Page, failed = false) => page.addInitScript((failed: boolean) => {
  const probe = window as unknown as MockWindow & { stoppedBriefs: string[]; workerStops: number };
  probe.stoppedBriefs = []; probe.workerStops = 0;
  let api: MockWindow["api"];
  Object.defineProperty(window, "api", {
    configurable: true, get: () => api,
    set(value: MockWindow["api"]) {
      api = value;
      api.managerBrief = async id => ({ id, status: probe.stoppedBriefs.includes(id) ? "stopped" : failed ? "failed" : "running",
        state: probe.stoppedBriefs.includes(id) ? "delivered" : failed ? "undelivered" : "sent", error: failed ? "Provider unavailable" : null, answer: null });
      api.stopManagerBrief = async id => { probe.stoppedBriefs.push(id); };
      api.stopWorker = async () => { probe.workerStops++; };
      const builder = api.builder;
      api.builder = async () => {
        const chat = await builder();
        const snapshot = { ...chat.getSnapshot(), messages: [{ id: "manager-calls", role: "assistant" as const, streaming: false,
          createdAt: Date.now(), parts: (failed ? ["mb_first"] : ["mb_first", "mb_second"]).map(id => ({
            id, type: "tool" as const, name: "bot__work_on_bot", state: "done" as const,
            args: { bot: "mochi", task: "Add a command" }, result: { text: "", content: [], data: { sentTo: "manager", agentId: "shared-manager", brief: id, bot: { id: "bot_mochi", name: "mochi" } } },
          })) }] };
        return { ...chat, getSnapshot: () => snapshot };
      };
    },
  });
}, failed);

test("Stop addresses only its brief and the status read settles it without an AI notice", async ({ page }) => {
  await instrument(page);
  await page.goto("/?mock=seeded&fast");
  const stops = page.getByRole("button", { name: "Stop working on mochi", exact: true });
  await expect(stops).toHaveCount(2);
  await stops.nth(1).click();
  await expect(page.getByText(/Stopped working on .*mochi/)).toBeVisible();
  await expect(stops).toHaveCount(1);
  await expect(page.getByText(/manager is on it/)).toHaveCount(1);
  expect(await page.evaluate(() => {
    const probe = window as unknown as MockWindow & { stoppedBriefs: string[]; workerStops: number };
    return { stopped: probe.stoppedBriefs, workers: probe.workerStops };
  })).toEqual({ stopped: ["mb_second"], workers: 0 });
});

test("an undelivered manager failure ends working and shows its error without another AI turn", async ({ page }) => {
  await instrument(page, true);
  await page.goto("/?mock=seeded&fast");
  const failed = page.getByRole("button", { name: /Couldn't finish .*mochi/ });
  await expect(failed).toBeVisible();
  await expect(page.getByText(/manager is on it/)).toHaveCount(0);
  await failed.click();
  await expect(page.getByText("Provider unavailable", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop working on mochi", exact: true })).toHaveCount(0);
});
