import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@/api", () => ({ api: {} }));
beforeEach(() => vi.resetModules());

const state = () => import("./announcement-state");

it("latches an ineligible or busy first open, even across later mounts and refetches", async () => {
  const { considerAnnouncementWindow, announcementWindow } = await state();
  const prepare = vi.fn(async () => {});
  const claim = vi.fn(async () => ({ recorded: true }));
  await considerAnnouncementWindow(() => false, prepare, claim);
  await considerAnnouncementWindow(() => true, prepare, claim);
  expect(announcementWindow().decision).toBe("declined");
  expect(prepare).not.toHaveBeenCalled();
  expect(claim).not.toHaveBeenCalled();
});

it("awaits the claim and keeps other mounts from claiming while pending", async () => {
  const { considerAnnouncementWindow, announcementWindow } = await state();
  let finish!: (result: { recorded: boolean }) => void;
  const claim = vi.fn(() => new Promise<{ recorded: boolean }>(resolve => { finish = resolve; }));
  const pending = considerAnnouncementWindow(() => true, async () => {}, claim);
  await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(1));
  expect(announcementWindow()).toMatchObject({ decision: "waiting", shown: false, open: false });
  await considerAnnouncementWindow(() => true, async () => {}, claim);
  expect(claim).toHaveBeenCalledTimes(1);
  finish({ recorded: true });
  await pending;
  expect(announcementWindow()).toMatchObject({ decision: "shown", shown: true, open: true });
});

for (const failure of ["chunk", "false", "network", "older node", "empty response", "busy after wait"] as const) {
  it(`declines this load on ${failure}`, async () => {
    const { considerAnnouncementWindow, announcementWindow } = await state();
    let calm = true;
    const claim = vi.fn(async () => {
      if (failure === "network" || failure === "older node") throw new Error(failure);
      if (failure === "empty response") return undefined as never;
      return { recorded: false };
    });
    await considerAnnouncementWindow(() => calm, async () => {
      if (failure === "chunk") throw new Error("chunk failed");
      if (failure === "busy after wait") calm = false;
    }, claim);
    expect(announcementWindow()).toMatchObject({ decision: "declined", shown: false, open: false });
    if (failure === "chunk" || failure === "busy after wait") expect(claim).not.toHaveBeenCalled();
    const again = vi.fn(async () => ({ recorded: true }));
    await considerAnnouncementWindow(() => true, async () => {}, again);
    expect(again).not.toHaveBeenCalled();
  });
}
