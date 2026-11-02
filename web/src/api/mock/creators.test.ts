import { expect, test, vi } from "vitest";
import { CREATOR_STATUSES, CREATOR_DAILY_CREDITS } from "@shared/creators";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { CREATOR_ANNOUNCEMENT } from "@shared/announcements";
import { creatorMeSchema, creatorCodeCheckSchema, opsCreatorsSchema } from "../types";
import { seedState } from "./db";
import { mockCreatorMe, mockCreatorCodeCheck, mockApplyCreator, mockAddCreatorVideo, mockWithdrawCreator, mockOpsCreator, mockOpsCreators } from "./creators";
import { mockMeResponse } from "./help";
import { mockRedeemCode } from "./rewards";
import { mockReferralInvite } from "./referrals";

test("all creator states parse; locked is absent on Me and approved has the shared allowance and fixture stats", () => {
  const state = seedState("seeded");
  for (const status of CREATOR_STATUSES) {
    state.creatorStatus = status;
    expect(creatorMeSchema.parse(mockCreatorMe(state)).status).toBe(status);
    expect(mockMeResponse(state).creator).toBe(status === "locked" ? undefined : status);
  }
  state.creatorStatus = "approved";
  expect(mockCreatorMe(state)).toMatchObject({ code: "SKY", dailyCredits: CREATOR_DAILY_CREDITS, stats: { views: 41, signups: 6, makers: 2 } });
});

test("code checks use mock ownership, reserve pending codes and suggest the next free suffix", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer";
  expect(creatorCodeCheckSchema.parse(mockCreatorCodeCheck(state, " rowan "))).toEqual({ code: "ROWAN", available: true, reason: null, suggestion: null });
  for (const code of ["SKY", "QUILL", "MIRA", "CAMEL50", "MOCK2345"]) {
    expect(mockCreatorCodeCheck(state, code)).toEqual({ code, available: false, reason: "taken", suggestion: code + "1" });
  }
  for (const code of ["CAMEL", "AB", "WITH-DASH", "A".repeat(21)]) {
    expect(mockCreatorCodeCheck(state, code)).toEqual({ code, available: false, reason: "bad_code", suggestion: null });
  }
  state.opsCreators = mockOpsCreators();
  state.opsCreators.pending[0].code = "SKY1";
  expect(mockCreatorCodeCheck(state, "SKY").suggestion).toBe("SKY2");
  const own = mockApplyCreator(state, { socialUrl: "https://example.org/rowan", videoUrl: "https://example.org/video", code: "ROWAN", disclosure: true });
  expect(mockCreatorCodeCheck(state, own.code!).available).toBe(true);
  state.creator = { ...own, status: "declined" };
  expect(mockCreatorCodeCheck(state, own.code!).available).toBe(true);
  state.opsCreatorAccounts = Object.fromEntries(["SKY2", "SKY3", "SKY4", "SKY5", "SKY6", "SKY7", "SKY8", "SKY9", "SKYTV"].map(code => [code, { ...own, code }]));
  expect(mockCreatorCodeCheck(state, "SKY").suggestion).toBe("SKYBOT");
  state.opsCreatorAccounts.SKYBOT = { ...own, code: "SKYBOT" };
  expect(mockCreatorCodeCheck(state, "SKY").suggestion).toBeNull();
  const long = "A".repeat(20);
  state.opsCreatorAccounts.long = { ...own, code: long };
  expect(mockCreatorCodeCheck(state, long)).toEqual({ code: long, available: false, reason: "taken", suggestion: null });
});

test("application edits preserve the queue date and withdrawal restores the offer", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer"; state.announcement = { id: CREATOR_ANNOUNCEMENT, actions: [] };
  const input = { socialUrl: "https://example.org/sky", videoUrl: "https://example.org/video", code: "rowan", disclosure: true };
  expect(() => mockApplyCreator(state, { ...input, code: "CAMEL" })).toThrow(expect.objectContaining({ code: "bad_code" }));
  expect(mockApplyCreator(state, input).status).toBe("pending"); expect(mockMeResponse(state).announcements).toEqual([]);
  const appliedAt = mockCreatorMe(state).appliedAt;
  expect(mockApplyCreator(state, { ...input, code: "EDITED" })).toMatchObject({ code: "EDITED", appliedAt });
  expect(() => mockApplyCreator(state, { ...input, code: "TAKEN" })).toThrow(expect.objectContaining({ code: "code_taken" }));
  expect(mockWithdrawCreator(state).status).toBe("offer");
  expect(mockWithdrawCreator.bind(null, state)).toThrow(expect.objectContaining({ code: "creator_state" }));
});

test("typed creator codes pay once, reflect in the wallet, and OLD gives the age error", () => {
  const state = seedState("seeded");
  expect(mockRedeemCode(state, " sky ")).toEqual({ credits: REFERRAL_CREDITS, waiting: false });
  expect(mockMeResponse(state).credits?.balance).toBe(REFERRAL_CREDITS);
  expect(mockReferralInvite("SKY").creator).toBe(true);
  expect(() => mockRedeemCode(state, "SKY")).toThrow(expect.objectContaining({ code: "code_already_referred" }));
  expect(() => mockRedeemCode(state, "OLD")).toThrow(expect.objectContaining({ code: "code_new_accounts" }));
});

test("ops decisions update the target and report without changing the signed-in creator", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer";
  expect(opsCreatorsSchema.parse(mockOpsCreators()).summary.pending).toBe(1);
  expect(mockOpsCreator(state, "creator-pending", { action: "approve" }).status).toBe("approved");
  expect(opsCreatorsSchema.parse(state.opsCreators).summary.pending).toBe(0);
  expect(state.creatorStatus).toBe("offer");
  expect(mockOpsCreator(state, "creator-pending", { action: "remove" }).status).toBe("removed");
  expect(state.opsCreators?.summary.removed).toBe(1);
  for (const action of ["approve", "extend"] as const) {
    expect(() => mockOpsCreator(state, "creator-pending", { action, days: 7 })).toThrow(expect.objectContaining({
      status: 409, code: "creator_state", message: "Removed accounts can't be approved again.",
    }));
  }
});

test("videos renew ended limits without stacking, refuse duplicates and retain only ten newest in status", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  try {
    const state = seedState("seeded"); state.creatorStatus = "ended";
    expect(mockCreatorMe(state).videos.some(v => v.rejected)).toBe(true);
    const input = { url: "https://youtu.be/new" };
    const first = mockAddCreatorVideo(state, input);
    expect(first.status).toBe("approved"); expect(first.activeUntil).toBe("2026-11-09T12:00:00.000Z");
    expect(mockAddCreatorVideo(state, { url: "https://youtu.be/second" }).activeUntil).toBe(first.activeUntil);
    expect(() => mockAddCreatorVideo(state, { url: "http://www.youtube.com/watch/?v=new&tracking=x" })).toThrow(expect.objectContaining({ code: "video_used" }));
    expect(() => mockAddCreatorVideo(state, { url: "https://youtu.be/sky-rejected" })).toThrow(expect.objectContaining({ code: "video_used" }));
    expect(() => mockAddCreatorVideo(state, { url: "bad" })).toThrow(expect.objectContaining({ code: "bad_video_url" }));
    for (let i = 0; i < 10; i++) mockAddCreatorVideo(state, { url: `https://example.org/${i}` });
    expect(mockCreatorMe(state).videos).toHaveLength(10);
    expect(() => mockAddCreatorVideo(state, input)).toThrow(expect.objectContaining({ code: "video_used" }));
    vi.setSystemTime(new Date("2026-11-12T12:00:00Z"));
    expect(mockCreatorMe(state).status).toBe("ended");
    expect(mockAddCreatorVideo(state, { url: "https://youtu.be/return" }).activeUntil).toBe("2026-11-19T12:00:00.000Z");
  } finally { vi.useRealTimers(); }
});

test("ops rejection updates video counts and expiry and forbids repeats or another creator's video", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer";
  const approved = mockOpsCreator(state, "creator-pending", { action: "approve" });
  expect(approved.videos).toHaveLength(1);
  expect(() => mockOpsCreator(state, "creator-ended", { action: "reject_video", video: approved.videos[0].id })).toThrow(expect.objectContaining({ code: "creator_state" }));
  const rejected = mockOpsCreator(state, "creator-pending", { action: "reject_video", video: approved.videos[0].id, reason: "not_new" });
  expect(rejected.status).toBe("ended"); expect(rejected.videos[0]).toMatchObject({ rejected: true, reason: "not_new" });
  expect(state.opsCreators?.creators.find(c => c.id === "creator-pending")).toMatchObject({ videos: 0, last_video_at: null });
  expect(state.opsCreators?.recent_videos[0].rejected).toBe(true);
  expect(opsCreatorsSchema.parse(state.opsCreators).summary.ended).toBe(2);
  expect(() => mockOpsCreator(state, "creator-pending", { action: "reject_video", video: approved.videos[0].id })).toThrow(expect.objectContaining({ code: "creator_state" }));
  expect(() => mockApplyCreator(state, { socialUrl: "https://example.org/profile", videoUrl: "https://youtu.be/camelbot", code: "NEW", disclosure: true })).toThrow(expect.objectContaining({ code: "video_used" }));
  expect(() => mockOpsCreator(state, "creator-pending", { action: "reject_video", video: "9999" })).toThrow(expect.objectContaining({ code: "not_found" }));
});

test("unapproved mock creators cannot add videos and approvals cannot be reapplied or withdrawn", () => {
  const state = seedState("seeded");
  for (const status of ["locked", "offer", "pending", "declined", "removed"] as const) {
    state.creatorStatus = status;
    expect(() => mockAddCreatorVideo(state, { url: "https://youtu.be/new" })).toThrow(expect.objectContaining({ code: "creator_state" }));
  }
  state.creatorStatus = "approved";
  expect(() => mockApplyCreator(state, { socialUrl: "https://example.org/profile", videoUrl: "https://youtu.be/new", code: "NEW", disclosure: true })).toThrow(expect.objectContaining({ code: "already_applied" }));
  expect(() => mockWithdrawCreator(state)).toThrow(expect.objectContaining({ code: "creator_state" }));
});

test("mock applications share profile parsing, dedupe claims, replace edits and enforce ownership", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer";
  const base = { videoUrl: "https://www.tiktok.com/@rowan/video/1", code: "ROWAN", disclosure: true };
  const profiles = [{ platform: "tiktok" as const, handle: "@rowan" }, { platform: "x" as const, handle: "rowan" }];
  const applied = mockApplyCreator(state, { ...base, profiles: [...profiles, { platform: "other", handle: "tiktok.com/@ROWAN" }, { platform: "youtube", handle: " " }] });
  expect(applied.profiles).toEqual([{ platform: "tiktok", handle: "rowan", url: "https://www.tiktok.com/@rowan" }, { platform: "x", handle: "rowan", url: "https://x.com/rowan" }]);
  expect(applied.socialUrl).toBe("https://www.tiktok.com/@rowan");
  expect(() => mockApplyCreator(state, { ...base, profiles: [] })).toThrow(expect.objectContaining({ code: "bad_profiles" }));
  expect(() => mockApplyCreator(state, { ...base, profiles: [...profiles, { platform: "youtube", handle: "rowan" }, { platform: "instagram", handle: "rowan" }] })).toThrow(expect.objectContaining({ code: "bad_profiles" }));
  expect(() => mockApplyCreator(state, { ...base, profiles: [{ platform: "other", handle: "junk" }] })).toThrow(expect.objectContaining({ code: "bad_profile" }));
  expect(() => mockApplyCreator(state, { ...base, profiles, videoUrl: "tiktok.com/@other/video/1" })).toThrow(expect.objectContaining({ code: "video_not_yours" }));
  expect(() => mockApplyCreator(state, { ...base, profiles: [{ platform: "youtube", handle: "mira" }], videoUrl: "https://youtu.be/new" })).toThrow(expect.objectContaining({ code: "profile_taken" }));
  state.creator = { ...applied, status: "declined" };
  expect(mockApplyCreator(state, { ...base, profiles }).profiles).toHaveLength(2);
  const edited = mockApplyCreator(state, { ...base, profiles: [profiles[0]] });
  state.creator = { ...edited, status: "approved", activeUntil: new Date().toISOString() };
  expect(() => mockAddCreatorVideo(state, { url: "https://tiktok.com/@other/video/2" })).toThrow(expect.objectContaining({ code: "video_not_yours" }));
  expect(mockAddCreatorVideo(state, { url: "https://tiktok.com/@rowan/video/2" }).videos[0]).toMatchObject({ author: "rowan", authorCheck: "link" });
  expect(mockAddCreatorVideo(state, { url: "https://youtu.be/unchecked" }).videos[0]).toMatchObject({ author: null, authorCheck: "unchecked" });
});

test("mock YouTube aliases accept known owners as unchecked, including mixed handle claims", () => {
  for (const alias of ["channel/UCabc", "c/name", "user/name"]) {
    for (const handle of [null, "rowan", "different"]) {
      const state = seedState("seeded"); state.creatorStatus = "offer";
      const profiles = [{ platform: "youtube" as const, handle: `https://youtube.com/${alias}` },
        ...(handle ? [{ platform: "youtube" as const, handle }] : [])];
      const applied = mockApplyCreator(state, { profiles, videoUrl: "https://youtube.com/@rowan/shorts/app", code: "ROWAN", disclosure: true });
      state.creator = { ...applied, status: "approved", activeUntil: new Date().toISOString() };
      expect(mockAddCreatorVideo(state, { url: "https://youtube.com/@rowan/shorts/week" }).videos[0])
        .toMatchObject({ author: "rowan", authorCheck: "unchecked" });
      expect(() => mockAddCreatorVideo(state, { url: "https://tiktok.com/@rowan/video/1" }))
        .toThrow(expect.objectContaining({ code: "video_not_yours" }));
    }
  }
});

test("mock decline keeps claims and removal frees them; reports carry profiles and authors", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer";
  const input = { profiles: [{ platform: "youtube" as const, handle: "mira" }], videoUrl: "https://youtu.be/new-mira", code: "ROWAN", disclosure: true };
  mockOpsCreator(state, "creator-pending", { action: "decline" });
  expect(() => mockApplyCreator(state, input)).toThrow(expect.objectContaining({ code: "profile_taken" }));
  mockOpsCreator(state, "creator-pending", { action: "remove" });
  expect(mockApplyCreator(state, input).profiles[0].handle).toBe("mira");
  expect(mockWithdrawCreator(state).profiles).toEqual([]);
  const report = opsCreatorsSchema.parse(mockOpsCreators());
  expect(report.pending[0].profiles[0].handle).toBe("mira");
  expect(report.pending[0].video_check).toBe("unchecked");
  expect(report.creators[0].profiles[0].handle).toBe("sky");
  expect(report.recent_videos[0]).toMatchObject({ author: "sky", author_check: "link" });
  expect(report.recent_videos.some(v => v.author_check === "unchecked")).toBe(true);
});
