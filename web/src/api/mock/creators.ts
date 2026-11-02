import { CREATORS, CREATOR_CODE, CREATOR_DAILY_CREDITS, RESERVED_CREATOR_CODES, creatorCode } from "@shared/creators";
import { ApiError, type ApplyCreator, type CreatorMe, type OpsCreator, type OpsCreators } from "../types";
import { save, type MockState } from "./db";

const DAY = 86_400_000;
export function mockCreatorMe(state: MockState): CreatorMe {
  if (state.creator) return structuredClone(state.creator);
  const status = state.creatorStatus ?? "locked", applied = !["locked", "offer"].includes(status), approved = status === "approved" || status === "ended";
  return { enabled: true, status, activeDays: status === "locked" ? 2 : 6, needDays: CREATORS.minActiveDays, live: true,
    code: applied ? "SKY" : null, link: approved ? "https://bots.camelai.com/r/SKY" : null,
    socialUrl: applied ? "https://www.tiktok.com/@sky" : null, videoUrl: applied ? "https://www.tiktok.com/@sky/video/12345" : null,
    appliedAt: applied ? new Date(Date.now() - 12 * DAY).toISOString() : null, activeUntil: approved ? new Date(Date.now() + (status === "ended" ? -1 : 48) * DAY).toISOString() : null,
    declineReason: status === "declined" ? "not_about_camelbot" : null, suggestedCode: "ROWAN",
    stats: approved ? { views: 41, signups: 6, makers: 2 } : { views: 0, signups: 0, makers: 0 }, dailyCredits: CREATOR_DAILY_CREDITS };
}
export function mockApplyCreator(state: MockState, input: ApplyCreator): CreatorMe {
  const current = mockCreatorMe(state);
  if (current.status === "locked") throw new ApiError(403, "not_eligible", "Use camelBot on a few more days to apply.");
  if (current.status === "removed") throw new ApiError(403, "creator_removed", "Your creator account was removed.");
  if (!["offer", "declined"].includes(current.status)) throw new ApiError(409, "already_applied", "You already applied.");
  for (const [kind, value] of [["social", input.socialUrl], ["video", input.videoUrl]]) {
    let valid = false;
    try { const url = new URL(value); valid = value.length <= 500 && ["https:", "http:"].includes(url.protocol) && url.hostname.includes("."); } catch { /* Field error below. */ }
    if (!valid) throw new ApiError(400, `bad_${kind}_url`, "Use a full http or https link.");
  }
  const code = creatorCode(input.code);
  if (!CREATOR_CODE.test(code) || RESERVED_CREATOR_CODES.includes(code)) throw new ApiError(400, "bad_code", "Choose another code.");
  if (["TAKEN", "CAMEL50", "MOCK2345"].includes(code)) throw new ApiError(409, "code_taken", "That code is taken.");
  if (!input.disclosure) throw new ApiError(400, "no_disclosure", "Agree to disclose sponsorship.");
  state.creator = { ...current, code, socialUrl: input.socialUrl, videoUrl: input.videoUrl, status: "pending", appliedAt: new Date().toISOString(), declineReason: null };
  state.creatorStatus = "pending"; save(state); return structuredClone(state.creator);
}
export function mockOpsCreator(state: MockState, user: string, input: OpsCreator): CreatorMe {
  const report = state.opsCreators ??= mockOpsCreators(), now = Date.now();
  const pending = report.pending.find(row => row.id === user), row = report.creators.find(row => row.id === user);
  const saved = state.opsCreatorAccounts?.[user];
  if (!pending && !row && !saved) throw new ApiError(404, "not_found", "Creator application not found.");
  const current: CreatorMe = saved ?? { ...mockCreatorMe({ ...state, creator: undefined, creatorStatus: pending ? "pending" : row!.status as CreatorMe["status"] }),
    code: pending?.code ?? row!.code, socialUrl: pending?.social_url ?? null, videoUrl: pending?.video_url ?? null,
    appliedAt: pending?.applied_at ?? row!.approved_at, activeUntil: row?.active_until ?? null };
  if (input.action === "approve" && ["approved", "ended"].includes(current.status)
    || input.action === "decline" && current.status !== "pending"
    || input.action === "extend" && !["approved", "ended"].includes(current.status)
    || input.action === "remove" && current.status === "removed") throw new ApiError(409, "creator_state", "That action is not available.");
  const status = input.action === "approve" || input.action === "extend" ? "approved" : input.action === "decline" ? "declined" : "removed";
  const code = creatorCode(input.code ?? current.code ?? "SKY");
  if (!CREATOR_CODE.test(code) || RESERVED_CREATOR_CODES.includes(code)) throw new ApiError(400, "bad_code", "Choose another code.");
  if (input.action === "extend" && (!Number.isSafeInteger(input.days) || input.days! <= 0)) throw new ApiError(400, "bad_days", "Give a positive whole number of days.");
  const updated: CreatorMe = { ...current, status, code, link: status === "approved" ? `https://bots.camelai.com/r/${code}` : null,
    activeUntil: input.action === "extend" ? new Date(Math.max(now, current.activeUntil ? Date.parse(current.activeUntil) : now) + input.days! * DAY).toISOString() : status === "approved" ? new Date(now + CREATORS.startDays * DAY).toISOString() : null,
    declineReason: status === "declined" ? (input.reason ?? "other") as CreatorMe["declineReason"] : null };
  (state.opsCreatorAccounts ??= {})[user] = updated;
  report.pending = report.pending.filter(row => row.id !== user);
  if (status !== "declined") {
    const next = { id: user, name: pending?.name ?? row?.name ?? user, status, code,
      approved_at: input.action === "approve" ? new Date(now).toISOString() : row?.approved_at ?? null,
      active_until: updated.activeUntil, limits_on: status === "approved", views: row?.views ?? 0, signups: row?.signups ?? 0,
      messaged: row?.messaged ?? 0, makers: row?.makers ?? 0, ai_usd_30d: row?.ai_usd_30d ?? 0, flags: row?.flags ?? [], team: row?.team ?? pending?.team ?? false };
    report.creators = [...report.creators.filter(row => row.id !== user), next];
  }
  Object.assign(report.summary, { pending: report.pending.length, active: report.creators.filter(row => row.status === "approved").length,
    ended: report.creators.filter(row => row.status === "ended").length, removed: report.creators.filter(row => row.status === "removed").length });
  save(state); return structuredClone(updated);
}
export function mockOpsCreators(): OpsCreators {
  const now = Date.now(), at = (days: number) => new Date(now + days * DAY).toISOString();
  return { summary: { pending: 1, active: 1, ended: 1, removed: 0, signups_30d: 9, makers_30d: 2, ai_usd_30d: 24.8, usd_per_maker_30d: 12.4 },
    pending: [{ id: "creator-pending", name: "Mira", applied_at: at(-1), code: "MIRA", social_url: "https://www.youtube.com/@mira",
      video_url: "https://www.youtube.com/watch?v=camelbot", joined: at(-20), active_days: 8, live_bots: 2, people_reached_7d: 18, discord_account_days: 560, team: false }],
    creators: [
      { id: "creator-sky", name: "Sky", status: "approved", code: "SKY", approved_at: at(-12), active_until: at(48), limits_on: true, views: 41,
        signups: 6, messaged: 4, makers: 2, ai_usd_30d: 18.4, flags: [], team: false },
      { id: "creator-ended", name: "Quill", status: "ended", code: "QUILL", approved_at: at(-35), active_until: at(-5), limits_on: false, views: 23,
        signups: 3, messaged: 1, makers: 0, ai_usd_30d: 6.4, flags: ["team"], team: true },
    ] };
}
