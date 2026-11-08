import { afterEach, expect, test, vi } from "vitest";
import { CREATORS, CREATOR_STATUSES, CREATOR_DAILY_CREDITS, CREATOR_NOTE_MAX, discordProfileUrl } from "@shared/creators";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { CREATOR_ANNOUNCEMENT } from "@shared/announcements";
import { creatorMeSchema, creatorCodeCheckSchema, opsCreatorsSchema } from "../types";
import { seedState } from "./db";
import { mockCreatorMe, mockCreatorCodeCheck, mockApplyCreator, mockAddCreatorVideo, mockWithdrawCreator, mockOpsCreator, mockOpsCreators } from "./creators";
import { mockMeResponse } from "./help";
import { mockRedeemCode } from "./rewards";
import { mockReferralInvite } from "./referrals";

afterEach(() => vi.useRealTimers());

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

test("videos wait for approval before renewing ended limits, refuse duplicates and retain only ten newest in status", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  try {
    const state = seedState("seeded"); state.creatorStatus = "ended";
    expect(mockCreatorMe(state).videos.some(v => v.rejected)).toBe(true);
    const activeUntil = mockCreatorMe(state).activeUntil;
    const input = { url: "https://youtu.be/new" };
    const first = mockAddCreatorVideo(state, input);
    expect(first.status).toBe("ended"); expect(first.activeUntil).toBe(activeUntil);
    expect(first.videos[0]).toMatchObject({ state: "waiting", rejected: false, note: null });
    expect(() => mockAddCreatorVideo(state, { url: "https://youtu.be/second" })).toThrow(expect.objectContaining({
      status: 409, code: "video_waiting", message: "Your last video is still waiting for us. You can add the next one once we've watched it.",
    }));
    const approved = mockOpsCreator(state, "self", { action: "approve_video", video: first.videos[0].id, note: " Thanks!\r\n\r\n\r\nA clear walkthrough. " });
    expect(creatorMeSchema.parse(approved)).toMatchObject({ status: "approved", activeUntil: "2026-11-09T12:00:00.000Z" });
    expect(approved.videos[0]).toMatchObject({ state: "approved", note: "Thanks!\n\nA clear walkthrough." });
    expect(() => mockAddCreatorVideo(state, { url: "http://www.youtube.com/watch/?v=new&tracking=x" })).toThrow(expect.objectContaining({ code: "video_used" }));
    expect(() => mockAddCreatorVideo(state, { url: "https://youtu.be/sky-rejected" })).toThrow(expect.objectContaining({ code: "video_used" }));
    expect(() => mockAddCreatorVideo(state, { url: "bad" })).toThrow(expect.objectContaining({ code: "bad_video_url" }));
    for (let i = 0; i < 10; i++) {
      const next = mockAddCreatorVideo(state, { url: `https://example.org/${i}` });
      expect(next.activeUntil).toBe(approved.activeUntil);
      expect(mockOpsCreator(state, "self", { action: "approve_video", video: next.videos[0].id }).activeUntil).toBe(approved.activeUntil);
    }
    expect(mockCreatorMe(state).videos).toHaveLength(10);
    expect(() => mockAddCreatorVideo(state, input)).toThrow(expect.objectContaining({ code: "video_used" }));
    vi.setSystemTime(new Date("2026-11-12T12:00:00Z"));
    expect(mockCreatorMe(state).status).toBe("ended");
    const returning = mockAddCreatorVideo(state, { url: "https://youtu.be/return" });
    expect(returning.status).toBe("ended"); expect(returning.activeUntil).toBe(approved.activeUntil);
    expect(mockOpsCreator(state, "self", { action: "approve_video", video: returning.videos[0].id }).activeUntil).toBe("2026-11-19T12:00:00.000Z");
  } finally { vi.useRealTimers(); }
});

test("ops rejection updates video counts and expiry and forbids repeats or another creator's video", () => {
  const state = seedState("seeded"); state.creatorStatus = "offer";
  const approved = mockOpsCreator(state, "creator-pending", { action: "approve", note: " Welcome to the program! " });
  expect(approved.videos).toHaveLength(1);
  expect(approved.videos[0]).toMatchObject({ state: "approved", note: "Welcome to the program!" });
  expect(() => mockOpsCreator(state, "creator-ended", { action: "reject_video", video: approved.videos[0].id })).toThrow(expect.objectContaining({ code: "creator_state" }));
  const rejected = mockOpsCreator(state, "creator-pending", { action: "reject_video", video: approved.videos[0].id, reason: "not_new", note: " Please add a new video. " });
  expect(rejected.status).toBe("ended"); expect(rejected.videos[0]).toMatchObject({ state: "rejected", rejected: true, reason: "not_new", note: "Please add a new video." });
  expect(state.opsCreators?.creators.find(c => c.id === "creator-pending")).toMatchObject({ videos: 0, last_video_at: null });
  expect(state.opsCreators?.recent_videos[0]).toMatchObject({ state: "rejected", reason: "not_new", note: "Please add a new video.", decided_by: "Mock team" });
  expect(opsCreatorsSchema.parse(state.opsCreators).summary.ended).toBe(2);
  expect(() => mockOpsCreator(state, "creator-pending", { action: "reject_video", video: approved.videos[0].id })).toThrow(expect.objectContaining({ code: "creator_state" }));
  expect(() => mockApplyCreator(state, { socialUrl: "https://example.org/profile", videoUrl: "https://youtu.be/camelbot", code: "NEW", disclosure: true })).toThrow(expect.objectContaining({ code: "video_used" }));
  expect(() => mockOpsCreator(state, "creator-pending", { action: "reject_video", video: "9999" })).toThrow(expect.objectContaining({ code: "not_found" }));
});

test("ops fixtures include ordered waiting videos, approved comparisons, held limits and Discord people", () => {
  const report = opsCreatorsSchema.parse(mockOpsCreators());
  expect(report.summary).toMatchObject({ pending: 1, videos_waiting: 2, declined: 1, active: 2, ended: 1, removed: 0 });
  expect(report.waiting_videos.map(v => v.added_at)).toEqual(report.waiting_videos.map(v => v.added_at).sort());
  const sky = report.waiting_videos.find(v => v.creator === "creator-sky")!;
  expect(sky).toMatchObject({ held: false, username: "sky", discord_url: null });
  expect(sky.previous.map(v => v.id)).toEqual(["4", "1"]);
  for (const previous of sky.previous) expect(report.recent_videos.find(v => v.id === previous.id)?.state).toBe("approved");
  const held = report.creators.find(c => c.held)!;
  expect(held).toMatchObject({ status: "approved", waiting: true, limits_on: true });
  expect(Date.parse(held.active_until!)).toBeLessThan(Date.now());
  expect(held.username).toBeTruthy(); expect(held.discord_url).toBe(discordProfileUrl(held.id));
  expect(report.waiting_videos.find(v => v.creator === held.id)).toMatchObject({ held: true, discord_url: held.discord_url });
  expect(report.declined[0]).toMatchObject({ reason: "not_about_camelbot", decided_by: "Mock team" });
  expect(report.declined[0].note).toBeTruthy(); expect(report.declined[0].discord_url).toBeTruthy();
  for (const state of ["approved", "rejected"] as const) {
    expect(report.recent_videos.find(v => v.state === state && v.note)).toMatchObject({ decided_by: "Mock team" });
  }
  const state = seedState("seeded"); state.creatorStatus = "approved";
  expect(mockCreatorMe(state).videos.find(v => v.state === "approved" && v.note)).toBeDefined();
  expect(mockCreatorMe(state).videos.find(v => v.state === "rejected" && v.note)).toBeDefined();
});

test("a video submitted before expiry holds signed-in limits until the team decides", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  const state = seedState("seeded"); state.creatorStatus = "approved";
  const activeUntil = mockCreatorMe(state).activeUntil;
  const waiting = mockAddCreatorVideo(state, { url: "https://youtu.be/hold" });
  expect(waiting.activeUntil).toBe(activeUntil);
  vi.setSystemTime(new Date("2026-11-08T12:00:00Z"));
  expect(mockCreatorMe(state)).toMatchObject({ status: "approved", activeUntil });
  const atDeadline = structuredClone(state);
  atDeadline.creatorVideos!.find(v => v.id === waiting.videos[0].id)!.addedAt = activeUntil!;
  expect(mockCreatorMe(atDeadline).status).toBe("ended");
  expect(() => mockAddCreatorVideo(state, { url: "https://youtu.be/too-soon" })).toThrow(expect.objectContaining({ code: "video_waiting" }));
  const rejected = mockOpsCreator(state, "self", { action: "reject_video", video: waiting.videos[0].id, reason: "not_found", note: " Make the video public and try again. " });
  expect(rejected).toMatchObject({ status: "ended", activeUntil });
  expect(rejected.videos[0]).toMatchObject({ state: "rejected", reason: "not_found", note: "Make the video public and try again." });
  expect(state.opsCreators?.creators.find(c => c.id === "self")).toMatchObject({ status: "ended", held: false, waiting: false });
  expect(mockAddCreatorVideo(state, { url: "https://youtu.be/try-again" })).toMatchObject({ status: "ended", activeUntil });
});

test("ops approvals release the hold, record the decision, and require the creator's waiting video", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  const state = seedState("seeded"); state.creatorStatus = "offer"; state.opsCreators = mockOpsCreators();
  const held = state.opsCreators.waiting_videos.find(v => v.held)!;
  expect(() => mockOpsCreator(state, "creator-sky", { action: "approve_video", video: held.id })).toThrow(expect.objectContaining({ code: "creator_state" }));
  expect(() => mockOpsCreator(state, held.creator, { action: "approve_video", video: "missing" })).toThrow(expect.objectContaining({ code: "not_found" }));
  for (const video of ["4", "3"]) {
    expect(() => mockOpsCreator(state, "creator-sky", { action: "approve_video", video })).toThrow(expect.objectContaining({ code: "creator_state" }));
  }
  const approved = mockOpsCreator(state, held.creator, { action: "approve_video", video: held.id, note: " Thanks for waiting! " });
  expect(approved).toMatchObject({ status: "approved", activeUntil: "2026-11-09T12:00:00.000Z" });
  const report = opsCreatorsSchema.parse(state.opsCreators);
  expect(report.creators.find(c => c.id === held.creator)).toMatchObject({ held: false, waiting: false, videos: 2, limits_on: true });
  expect(report.recent_videos.find(v => v.id === held.id)).toMatchObject({ state: "approved", reason: null, note: "Thanks for waiting!", decided_at: "2026-11-02T12:00:00.000Z", decided_by: "Mock team" });
  expect(report.waiting_videos.map(v => v.id)).not.toContain(held.id);
  expect(report.summary.videos_waiting).toBe(1);
  expect(() => mockOpsCreator(state, held.creator, { action: "approve_video", video: held.id })).toThrow(expect.objectContaining({ code: "creator_state" }));
  mockOpsCreator(state, "creator-sky", { action: "remove" });
  expect(() => mockOpsCreator(state, "creator-sky", { action: "approve_video", video: "7" })).toThrow(expect.objectContaining({ code: "creator_state" }));
  expect(state.opsCreators.summary.videos_waiting).toBe(0);
});

test("approval preserves a longer extension and waiting rejection never shortens it", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  const state = seedState("seeded"); state.creatorStatus = "approved";
  state.creator = { ...mockCreatorMe(state), activeUntil: "2026-12-01T12:00:00.000Z" };
  const waiting = mockAddCreatorVideo(state, { url: "https://youtu.be/extended" });
  expect(mockOpsCreator(state, "self", { action: "approve_video", video: waiting.videos[0].id }).activeUntil).toBe("2026-12-01T12:00:00.000Z");
  const second = mockAddCreatorVideo(state, { url: "https://youtu.be/extended-rejected" });
  expect(mockOpsCreator(state, "self", { action: "reject_video", video: second.videos[0].id }).activeUntil).toBe("2026-12-01T12:00:00.000Z");
  expect(state.opsCreators?.creators.find(c => c.id === "self")).toMatchObject({ status: "approved", waiting: false, videos: 3 });
});

test("rejecting approved videos uses the remaining approval time and excludes newer waiting videos", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  const state = seedState("seeded"); state.creatorStatus = "ended";
  const first = mockAddCreatorVideo(state, { url: "https://youtu.be/first-approved" }).videos[0];
  vi.setSystemTime(new Date("2026-11-04T12:00:00Z"));
  const firstApproval = mockOpsCreator(state, "self", { action: "approve_video", video: first.id });
  expect(firstApproval.activeUntil).toBe("2026-11-11T12:00:00.000Z");
  const second = mockAddCreatorVideo(state, { url: "https://youtu.be/second-approved" }).videos[0];
  vi.setSystemTime(new Date("2026-11-05T12:00:00Z"));
  mockOpsCreator(state, "self", { action: "approve_video", video: second.id });
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"));
  const waiting = mockAddCreatorVideo(state, { url: "https://youtu.be/still-waiting" }).videos[0];
  const rejected = mockOpsCreator(state, "self", { action: "reject_video", video: second.id, reason: "not_about_camelbot" });
  expect(rejected.activeUntil).toBe(firstApproval.activeUntil);
  expect(state.opsCreators?.waiting_videos.find(v => v.id === waiting.id)?.previous.map(v => v.id)).toEqual([first.id, "103", "101"]);
  vi.setSystemTime(new Date("2026-11-12T12:00:00Z"));
  expect(mockCreatorMe(state).status).toBe("approved");
  mockOpsCreator(state, "creator-ended", { action: "extend", days: CREATORS.weekDays });
  expect(state.opsCreators?.creators.find(c => c.id === "self")).toMatchObject({ status: "approved", held: true, waiting: true });
  const olderRejected = mockOpsCreator(state, "self", { action: "reject_video", video: first.id });
  expect(olderRejected).toMatchObject({ status: "ended", activeUntil: "2026-11-01T12:00:00.000Z" });
  expect(state.opsCreators?.waiting_videos.find(v => v.id === waiting.id)).toMatchObject({ held: false });
});

test("waiting videos remain reviewable after they age out of recent videos", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  const state = seedState("seeded"); state.creatorStatus = "offer"; state.opsCreators = mockOpsCreators();
  const waiting = state.opsCreators.waiting_videos.find(v => v.held)!;
  waiting.added_at = "2026-10-01T12:00:00.000Z";
  waiting.previous[0].added_at = "2026-09-25T12:00:00.000Z";
  const oldIds = [waiting.id, ...waiting.previous.map(v => v.id)];
  state.opsCreators.recent_videos = state.opsCreators.recent_videos.filter(v => !oldIds.includes(v.id));
  const approved = mockOpsCreator(state, waiting.creator, { action: "approve_video", video: waiting.id });
  expect(approved.videos.find(v => v.id === waiting.id)).toMatchObject({ state: "approved" });
  expect(approved.activeUntil).toBe("2026-11-09T12:00:00.000Z");
  expect(state.opsCreators.summary.videos_waiting).toBe(1);
});

test("application notes are normalized, kept in declined decisions, and cleared on approval or reapplication", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
  const state = seedState("seeded"); state.creatorStatus = "offer";
  const declined = mockOpsCreator(state, "creator-pending", { action: "decline", reason: "not_found", note: " Please make it public.\r\n\r\n\r\nThen apply again. " });
  expect(declined).toMatchObject({ status: "declined", declineReason: "not_found", declineNote: "Please make it public.\n\nThen apply again." });
  const report = opsCreatorsSchema.parse(state.opsCreators);
  expect(report.summary).toMatchObject({ pending: 0, declined: 2 });
  expect(report.declined[0]).toMatchObject({ id: "creator-pending", username: "mira", discord_url: null, reason: "not_found", note: declined.declineNote,
    decided_at: "2026-11-02T12:00:00.000Z", decided_by: "Mock team" });
  expect(mockOpsCreator(state, "creator-pending", { action: "approve", note: " \r\n " })).toMatchObject({ status: "approved", declineReason: null, declineNote: null, videos: [expect.objectContaining({ state: "approved", note: null })] });
  expect(state.opsCreators?.declined.map(c => c.id)).not.toContain("creator-pending");
  expect(state.opsCreators?.summary.declined).toBe(1);
  state.creator = declined; state.creatorStatus = "declined";
  expect(mockApplyCreator(state, { profiles: [{ platform: "youtube", handle: "new-rowan" }], videoUrl: "https://youtu.be/new-application", code: "ROWAN", disclosure: true }))
    .toMatchObject({ status: "pending", declineReason: null, declineNote: null });
});

test.each(["approve", "decline", "approve_video", "reject_video"] as const)("%s refuses long notes before recording a decision", action => {
  const state = seedState("seeded"); state.creatorStatus = "offer"; state.opsCreators = mockOpsCreators();
  const user = action.endsWith("_video") ? "creator-sky" : "creator-pending";
  const before = structuredClone(state.opsCreators);
  expect(() => mockOpsCreator(state, user, { action, video: "7", note: "x".repeat(CREATOR_NOTE_MAX + 1) }))
    .toThrow(expect.objectContaining({ status: 400, code: "bad_note" }));
  expect(state.opsCreatorAccounts).toBeUndefined();
  expect(state.opsCreators).toEqual(before);
  expect(() => mockOpsCreator(state, user, { action, video: "7", note: " ".repeat(CREATOR_NOTE_MAX + 1) }))
    .toThrow(expect.objectContaining({ status: 400, code: "bad_note" }));
  const updated = mockOpsCreator(state, user, { action, video: "7", note: "x".repeat(CREATOR_NOTE_MAX) });
  expect(action === "decline" ? updated.declineNote : updated.videos[0].note).toBe("x".repeat(CREATOR_NOTE_MAX));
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
  expect(() => mockApplyCreator(state, { ...base, profiles, videoUrl: "tiktok.com/@Other/video/1" })).toThrow(expect.objectContaining({ code: "video_not_yours",
    profile: { platform: "tiktok", handle: "Other", url: "https://www.tiktok.com/@Other" } }));
  expect(() => mockApplyCreator(state, { ...base, profiles: [{ platform: "youtube", handle: "mira" }], videoUrl: "https://youtube.com/@Mira/shorts/new" })).toThrow(expect.objectContaining({ code: "profile_taken",
    profile: { platform: "youtube", handle: "Mira", url: "https://www.youtube.com/@Mira" } }));
  expect(() => mockApplyCreator(state, { ...base, profiles, videoUrl: "https://youtube.com/@Mira/shorts/other" })).toThrow(expect.objectContaining({ code: "profile_taken",
    profile: { platform: "youtube", handle: "Mira", url: "https://www.youtube.com/@Mira" } }));
  state.creator = { ...applied, status: "declined" };
  expect(mockApplyCreator(state, { ...base, profiles }).profiles).toHaveLength(2);
  const edited = mockApplyCreator(state, { ...base, profiles: [profiles[0]] });
  state.creator = { ...edited, status: "approved", activeUntil: new Date().toISOString() };
  expect(() => mockAddCreatorVideo(state, { url: "https://tiktok.com/@other/video/2" })).toThrow(expect.objectContaining({ code: "video_new_profile" }));
  const weekly = mockAddCreatorVideo(state, { url: "https://tiktok.com/@rowan/video/2" });
  expect(weekly.videos[0]).toMatchObject({ author: "rowan", authorCheck: "link" });
  mockOpsCreator(state, "self", { action: "approve_video", video: weekly.videos[0].id });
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
      expect(() => mockAddCreatorVideo(state, { url: "https://tiktok.com/@rowan/video/1" }))
        .toThrow(expect.objectContaining({ code: "video_new_profile" }));
      expect(mockAddCreatorVideo(state, { url: "https://youtube.com/@rowan/shorts/week" }).videos[0])
        .toMatchObject({ author: "rowan", authorCheck: "unchecked" });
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

test("mock videos ask for the detected profile without writes and claim only the confirmed key", () => {
  const state = seedState("seeded"); state.creatorStatus = "approved";
  const before = structuredClone(state), url = "https://youtube.com/@Sky_Clips/shorts/new";
  const profile = { platform: "youtube", handle: "Sky_Clips", url: "https://www.youtube.com/@Sky_Clips" };
  for (const confirmed of [undefined, "youtube:different"]) {
    expect(() => mockAddCreatorVideo(state, { url, profile: confirmed })).toThrow(expect.objectContaining({ status: 409, code: "video_new_profile", profile }));
    expect(state).toEqual(before);
  }
  const added = mockAddCreatorVideo(state, { url, profile: "youtube:sky_clips" });
  expect(added.profiles).toContainEqual(profile);
  expect(added.videos[0]).toMatchObject({ state: "waiting", author: "Sky_Clips", authorCheck: "link" });
  expect(state.creatorVideos?.find(v => v.id === added.videos[0].id)?.newProfileKey).toBe("youtube:sky_clips");
  mockOpsCreator(state, "self", { action: "extend", days: 1 });
  const report = opsCreatorsSchema.parse(state.opsCreators);
  expect(report.waiting_videos.find(v => v.id === added.videos[0].id)?.new_profile).toEqual(profile);
  expect(report.recent_videos.find(v => v.id === added.videos[0].id)?.new_profile).toEqual(profile);
  const creator = report.creators.find(c => c.id === "self")!;
  expect(creator.history[0].new_profile).toEqual(profile);
  expect(creator.profiles.find(p => p.handle === "Sky_Clips")).toEqual({ ...profile, waiting: true });
  expect(creator.profiles.find(p => p.handle === "sky")?.waiting).toBe(false);
});

test("mock videos refuse someoneelse's profile before confirmation without writes", () => {
  const state = seedState("seeded"); state.creatorStatus = "approved";
  const before = structuredClone(state);
  for (const profile of [undefined, "tiktok:someoneelse"]) {
    expect(() => mockAddCreatorVideo(state, { url: "https://tiktok.com/@SomeoneElse/video/new", profile })).toThrow(expect.objectContaining({
      status: 409, code: "profile_taken", profile: { platform: "tiktok", handle: "SomeoneElse", url: "https://www.tiktok.com/@SomeoneElse" },
    }));
    expect(state).toEqual(before);
  }
});

test("mock video state, waiting and used checks precede the new profile question", () => {
  const state = seedState("seeded"), url = "https://youtube.com/@sky/shorts/sky-first";
  state.creatorStatus = "pending";
  expect(() => mockAddCreatorVideo(state, { url })).toThrow(expect.objectContaining({ code: "creator_state" }));
  state.creatorStatus = "approved";
  const waiting = mockAddCreatorVideo(state, { url: "https://youtu.be/waiting-order" }).videos[0];
  expect(() => mockAddCreatorVideo(state, { url })).toThrow(expect.objectContaining({ code: "video_waiting" }));
  expect(() => mockAddCreatorVideo(state, { url: "https://tiktok.com/@New/video/1" })).toThrow(expect.objectContaining({ code: "video_waiting" }));
  mockOpsCreator(state, "self", { action: "reject_video", video: waiting.id });
  expect(() => mockAddCreatorVideo(state, { url })).toThrow(expect.objectContaining({ code: "video_used" }));
});

test("mock videos with no detected account stay unchecked even with confirmation", () => {
  const state = seedState("seeded"); state.creatorStatus = "ended";
  const profiles = mockCreatorMe(state).profiles;
  const added = mockAddCreatorVideo(state, { url: "https://youtu.be/no-account", profile: "youtube:sky_clips" });
  expect(added.profiles).toEqual(profiles);
  expect(added.videos[0]).toMatchObject({ author: null, authorCheck: "unchecked", state: "waiting" });
  expect(state.creatorVideos?.find(v => v.id === added.videos[0].id)?.newProfileKey).toBeNull();
});

test("mock Don't count frees waiting profiles and only not_yours frees approved profiles", () => {
  for (const approved of [false, true]) {
    for (const reason of ["not_new", "not_yours"] as const) {
      const state = seedState("seeded"); state.creatorStatus = "approved";
      const added = mockAddCreatorVideo(state, { url: "https://tiktok.com/@NewProfile/video/1", profile: "tiktok:newprofile" }), id = added.videos[0].id;
      if (approved) {
        expect(mockOpsCreator(state, "self", { action: "approve_video", video: id }).profiles.some(p => p.handle === "NewProfile")).toBe(true);
        expect(state.opsCreators?.creators.find(c => c.id === "self")?.profiles.every(p => !p.waiting)).toBe(true);
      }
      const rejected = mockOpsCreator(state, "self", { action: "reject_video", video: id, reason });
      expect(rejected.profiles.some(p => p.handle === "NewProfile")).toBe(approved && reason !== "not_yours");
      const report = opsCreatorsSchema.parse(state.opsCreators);
      expect(report.creators.find(c => c.id === "self")?.profiles.some(p => p.handle === "NewProfile")).toBe(approved && reason !== "not_yours");
      expect(report.recent_videos.find(v => v.id === id)?.new_profile?.handle).toBe("NewProfile");
    }
  }
});

test("mock creators can add more than three profiles after approval", () => {
  const state = seedState("seeded"); state.creatorStatus = "approved";
  for (const handle of ["second", "third", "fourth"]) {
    const added = mockAddCreatorVideo(state, { url: `https://tiktok.com/@${handle}/video/1`, profile: `tiktok:${handle}` });
    mockOpsCreator(state, "self", { action: "approve_video", video: added.videos[0].id });
  }
  expect(mockCreatorMe(state).profiles).toHaveLength(4);
});
