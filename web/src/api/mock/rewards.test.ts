import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { REWARDS } from "@shared/rewards";
import { rewardsSchema } from "../types";
import { seedState } from "./db";
import { mockMeResponse } from "./help";
import { mockRewards, mockRedeemCode } from "./rewards";

afterEach(() => vi.useRealTimers());
// The mock dates its rows from Date.now(), and these tests compare two calls to it: a millisecond between them made the
// rows disagree (CI run 41362428530, 2026-11-01: "survive navigation and agree with Me"). The clock is frozen for every
// test in the file, as the first one already freezes it.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-30T23:59:00Z") }));
test("rewards mock uses the shared numbers, paid totals and UTC reset, with the newest server first", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-30T23:59:00Z") });
  const state = seedState("seeded");
  expect(mockRewards(state, "").enabled).toBe(false);
  const summary = rewardsSchema.parse(mockRewards(state, "?mockRewards=on"));
  expect(summary.enabled).toBe(true); expect(summary.live).toBe(true);
  expect(summary.resetsOn).toBe("2026-12-01");
  expect(summary.people).toMatchObject(REWARDS.person); expect(summary.servers).toMatchObject(REWARDS.server);
  expect(summary.totalCredits).toBe(summary.people.earnedCredits + summary.servers.earnedCredits);
  expect(summary.servers.recent[0].at).toBeGreaterThan(summary.servers.recent[1].at);
});
test("waiting, cap, empty and off mocks survive navigation and agree with Me", () => {
  const state = seedState("seeded");
  const waiting = mockRewards(state, "?mockRewards=waiting");
  expect(waiting.waitingCredits).toBe(7); expect(mockRewards(state, "")).toEqual(waiting);
  const cap = mockRewards(state, "?mockRewards=cap");
  expect(cap.people.thisMonth).toBe(REWARDS.person.cap); expect(cap.servers.thisMonth).toBe(REWARDS.server.cap);
  expect(mockRewards(state, "?mockRewards=empty").totalCredits).toBe(0);
  expect(mockRewards(state, "?mockRewards=off").enabled).toBe(false); expect(mockMeResponse(state).rewards).toBe(false);
  expect(mockRewards(state, "?mockRewards=on").enabled).toBe(true); expect(mockMeResponse(state).rewards).toBe(true);
});
test("the real response schema reads ISO times and mock milliseconds the same way", () => {
  const summary = mockRewards(seedState("seeded"), "");
  const wire = { ...summary, servers: { ...summary.servers, recent: summary.servers.recent.map(row => ({ ...row, at: new Date(row.at).toISOString() })) } };
  expect(rewardsSchema.parse(wire)).toEqual(summary);
});

test("codes redeem once with normalized input and update the reward totals", () => {
  const state = seedState("seeded");
  expect(mockRedeemCode(state, " camel50 ")).toEqual({ credits: REWARDS.code.credits, waiting: false });
  expect(mockRewards(state, "").codes.earnedCredits).toBe(REWARDS.code.credits);
  expect(mockMeResponse(state).credits?.balance).toBe(REWARDS.code.credits);
  for (const value of ["CAMEL50", "USED"]) expect(() => mockRedeemCode(state, value)).toThrow(expect.objectContaining({ code: "already_redeemed", status: 409 }));
  expect(() => mockRedeemCode(state, "wrong")).toThrow(expect.objectContaining({ code: "unknown_code", status: 404 }));
});

test("codes in the mock share one UTC monthly slot", () => {
  const state = seedState("seeded");
  mockRedeemCode(state, "CAMEL50");
  expect(() => mockRedeemCode(state, "CAMEL25")).toThrow(expect.objectContaining({ code: "code_monthly" }));
  vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
  expect(mockRedeemCode(state, "CAMEL25").credits).toBe(REWARDS.code.credits);
});
