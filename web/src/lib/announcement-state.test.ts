import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { INVITE_ANNOUNCEMENT } from "@shared/announcements";
import { boxBar } from "./announcement";
vi.mock("@/api", () => ({ api: {} }));
beforeEach(() => vi.resetModules());
afterEach(() => vi.useRealTimers());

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

for (const change of ["busy", "unmounted"] as const) {
  it(`keeps a recorded showing when the chat becomes ${change}, including the next mount`, async () => {
    const { considerAnnouncementWindow, announcementWindow } = await state();
    let mounted = true;
    let busy = false;
    const calm = vi.fn(() => mounted && !busy);
    let finish!: (result: { recorded: boolean }) => void;
    const claim = vi.fn(() => new Promise<{ recorded: boolean }>(resolve => { finish = resolve; }));
    const pending = considerAnnouncementWindow(calm, async () => {}, claim);
    await vi.waitFor(() => expect(claim).toHaveBeenCalledOnce());
    if (change === "busy") busy = true;
    else mounted = false;
    finish({ recorded: true });
    await pending;
    expect(calm).toHaveBeenCalledTimes(2);
    expect(announcementWindow()).toMatchObject({ decision: "shown", shown: true, open: true });
    mounted = true;
    busy = false;
    await considerAnnouncementWindow(calm, async () => {}, claim);
    expect(claim).toHaveBeenCalledOnce();
    expect(announcementWindow().open).toBe(true);
  });
}

for (const step of ["prepare", "claim"] as const) {
  it(`keeps bars off while waiting for ${step}, then restores them after ten seconds and ignores a late answer`, async () => {
    vi.useFakeTimers();
    const { considerAnnouncementWindow, announcementWindow } = await state();
    let finish!: (result: { recorded: boolean }) => void;
    const stalled = new Promise<{ recorded: boolean }>(resolve => { finish = resolve; });
    const prepare = vi.fn(() => step === "prepare" ? stalled : Promise.resolve());
    const claim = vi.fn(() => step === "claim" ? stalled : Promise.resolve({ recorded: true }));
    const bar = () => boxBar({ live: { bar: null, settled: true },
      me: { announcements: [INVITE_ANNOUNCEMENT], referrals: true }, usage: null, closed: new Set(),
      windowLoad: announcementWindow().decision !== "declined", now: Date.parse("2026-11-12T12:00:00Z") });
    const pending = considerAnnouncementWindow(() => true, prepare, claim);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(announcementWindow().decision).toBe("waiting");
    expect(bar()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(announcementWindow()).toMatchObject({ decision: "declined", shown: false, open: false });
    expect(bar()).toEqual({ kind: "announcement", announcement: INVITE_ANNOUNCEMENT });
    finish({ recorded: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(announcementWindow()).toMatchObject({ decision: "declined", shown: false, open: false });
    if (step === "prepare") expect(claim).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
}

it("gives preparation and the claim separate deadlines and clears both timers", async () => {
  vi.useFakeTimers();
  const { considerAnnouncementWindow, announcementWindow } = await state();
  const pending = considerAnnouncementWindow(() => true,
    () => new Promise(resolve => setTimeout(resolve, 9_000)),
    () => new Promise(resolve => setTimeout(() => resolve({ recorded: true }), 9_000)));
  await vi.advanceTimersByTimeAsync(18_000);
  await pending;
  expect(announcementWindow().decision).toBe("shown");
  expect(vi.getTimerCount()).toBe(0);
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
