import { CREATORS, CREATOR_PLATFORM_NAMES, creatorProfile, videoAccount, type CreatorProfile, CREATOR_CODE, CREATOR_DAILY_CREDITS, RESERVED_CREATOR_CODES, VIDEO_REASONS, creatorCode, creatorLink, creatorVideoKey } from "@shared/creators";
import { ApiError, type AddCreatorVideo, type ApplyCreator, type CreatorCodeCheck, type CreatorMe, type OpsCreator, type OpsCreators } from "../types";
import { save, type MockState } from "./db";

const DAY = 86_400_000;
const creatorState = () => new ApiError(409, "creator_state", "That action is not available.");
const validateUrl = (value: string, kind: "social" | "video") => {
  const link = creatorLink(value);
  if (link) return link;
  throw new ApiError(400, `bad_${kind}_url`, "Use a link like tiktok.com/@name.");
};
const validCode = (code: string) => CREATOR_CODE.test(code) && !RESERVED_CREATOR_CODES.includes(code);
const codeTaken = (state: MockState, code: string, user = "self") => {
  const report = state.opsCreators ?? mockOpsCreators();
  return ["TAKEN", "CAMEL50", "MOCK2345"].includes(code)
    || [...report.pending, ...report.creators].some(c => c.id !== user && c.code === code)
      && !(user === "self" && mockCreatorMe(state).code === code)
    || Object.entries(state.opsCreatorAccounts ?? {}).some(([id, creator]) => id !== user && creator.code === code)
    || user !== "self" && mockCreatorMe(state).code === code;
};
const checkCode = (state: MockState, code: string, user = "self") => {
  if (!validCode(code)) throw new ApiError(400, "bad_code", "Choose another code.");
  if (codeTaken(state, code, user)) throw new ApiError(409, "code_taken", "That code is taken.");
};
export function mockCreatorCodeCheck(state: MockState, input: string): CreatorCodeCheck {
  const code = creatorCode(input);
  if (!validCode(code)) return { code, available: false, reason: "bad_code", suggestion: null };
  if (!codeTaken(state, code)) return { code, available: true, reason: null, suggestion: null };
  const candidates = [..."123456789", "TV", "BOT"].map(suffix => (code + suffix).slice(0, 20));
  return { code, available: false, reason: "taken", suggestion: candidates.find(candidate => validCode(candidate) && !codeTaken(state, candidate)) ?? null };
}
function videos(state: MockState) {
  return state.creatorVideos ??= (state.opsCreators ?? mockOpsCreators()).recent_videos.map(v => ({ id: v.id, creator: v.creator,
    url: v.url, addedAt: v.added_at, author: v.author, authorCheck: v.author_check, rejected: v.rejected, reason: v.rejected ? "not_new" as const : null }));
}
function rememberVideos(state: MockState, user: string, current: CreatorMe) {
  const all = videos(state);
  for (const video of current.videos) if (!all.some(v => v.id === video.id)) all.push({ ...video, creator: user });
}
function checkVideo(state: MockState, url: string) {
  if (videos(state).some(v => creatorVideoKey(v.url) === creatorVideoKey(url)))
    throw new ApiError(409, "video_used", "That video has already been added. Add a new one.");
}
const videoList = (state: MockState, user: string) => videos(state).filter(v => v.creator === user)
  .sort((a, b) => b.addedAt.localeCompare(a.addedAt) || Number(b.id) - Number(a.id)).slice(0, 10)
  .map(({ creator: _creator, ...video }) => video);
function videoOwner(url: string, profiles: CreatorMe["profiles"]) {
  const account = videoAccount(url);
  if (!account) return { author: null, authorCheck: "unchecked" as const };
  const claims = profiles.filter(p => p.platform === account.platform);
  if (claims.some(p => p.handle.includes("/"))) return { author: account.handle, authorCheck: "unchecked" as const };
  if (!claims.some(p => creatorProfile(p.platform, p.url)?.key === `${account.platform}:${account.handle.toLowerCase()}`))
    throw new ApiError(400, "video_not_yours", `That video is from @${account.handle} on ${CREATOR_PLATFORM_NAMES[account.platform]}, not one of your profiles.`);
  return { author: account.handle, authorCheck: "link" as const };
}
function claimedProfiles(state: MockState): CreatorMe["profiles"] {
  const report = state.opsCreators ?? mockOpsCreators();
  return [...report.pending, ...report.creators].filter(c => !state.opsCreatorAccounts?.[c.id]).flatMap(c => c.profiles)
    .concat(Object.values(state.opsCreatorAccounts ?? {}).flatMap(c => c.profiles));
}
function recordVideo(state: MockState, user: string, url: string, now: number, profiles: CreatorMe["profiles"]) {
  const all = videos(state), id = String(Math.max(0, ...all.map(v => Number(v.id))) + 1);
  all.push({ id, creator: user, url, ...videoOwner(url, profiles), addedAt: new Date(now).toISOString(), rejected: false, reason: null });
}
export function mockCreatorMe(state: MockState): CreatorMe {
  if (state.creator) {
    const current = structuredClone(state.creator);
    if (["approved", "ended"].includes(current.status)) current.status = Date.parse(current.activeUntil!) > Date.now() ? "approved" : "ended";
    return current;
  }
  const status = state.creatorStatus ?? "locked", applied = !["locked", "offer"].includes(status), approved = status === "approved" || status === "ended";
  const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
  return { enabled: true, status, activeDays: status === "locked" ? 2 : 6, needDays: CREATORS.minActiveDays, live: true,
    code: applied ? "SKY" : null, link: approved ? "https://bots.camelai.com/r/SKY" : null,
    profiles: applied && status !== "removed" ? [creatorProfile("tiktok", "sky")!].map(({ key: _key, ...p }) => p) : [],
    socialUrl: applied ? "https://www.tiktok.com/@sky" : null, videoUrl: applied ? "https://www.tiktok.com/@sky/video/12345" : null,
    appliedAt: applied ? at(-12) : null, activeUntil: approved ? at(status === "ended" ? -1 : 5) : null,
    declineReason: status === "declined" ? "not_about_camelbot" : null, suggestedCode: "ROWAN",
    videos: approved ? [
      { id: "103", url: "https://www.youtube.com/watch?v=self-new", author: null, authorCheck: "unchecked", addedAt: at(status === "ended" ? -8 : -2), rejected: false, reason: null },
      { id: "102", url: "https://www.youtube.com/watch?v=self-rejected", author: null, authorCheck: "unchecked", addedAt: at(-10), rejected: true, reason: "not_new" },
      { id: "101", url: "https://www.tiktok.com/@sky/video/12345", author: "sky", authorCheck: "link", addedAt: at(-12), rejected: false, reason: null },
    ] : [],
    stats: approved ? { views: 41, signups: 6, makers: 2 } : { views: 0, signups: 0, makers: 0 }, dailyCredits: CREATOR_DAILY_CREDITS };
}
export function mockApplyCreator(state: MockState, input: ApplyCreator): CreatorMe {
  const current = mockCreatorMe(state);
  if (current.status === "locked") throw new ApiError(403, "not_eligible", "Use camelBot on a few more days to apply.");
  if (current.status === "removed") throw new ApiError(403, "creator_removed", "Your creator account was removed.");
  if (!["offer", "pending", "declined"].includes(current.status)) throw new ApiError(409, "already_applied", "You already applied.");
  const profiles: CreatorProfile[] = [];
  const rows = input.profiles ?? (input.socialUrl !== undefined ? [{ platform: "other" as const, handle: validateUrl(input.socialUrl, "social") }] : []);
  for (const [index, row] of rows.entries()) {
    if (!row.handle.trim()) continue;
    const profile = creatorProfile(row.platform, row.handle);
    if (!profile) throw new ApiError(400, "bad_profile", `Check profile ${index + 1}. Use a handle or a profile link.`);
    if (!profiles.some(p => p.key === profile.key)) profiles.push(profile);
  }
  if (!profiles.length || profiles.length > CREATORS.maxProfiles) throw new ApiError(400, "bad_profiles", "Add 1 to 3 profiles.");
  const socialUrl = profiles[0].url, videoUrl = validateUrl(input.videoUrl, "video"); checkVideo(state, videoUrl);
  videoOwner(videoUrl, profiles);
  const code = creatorCode(input.code); checkCode(state, code);
  if (!input.disclosure) throw new ApiError(400, "no_disclosure", "Agree to disclose sponsorship.");
  const taken = claimedProfiles(state).find(p => profiles.some(claim => claim.key === creatorProfile(p.platform, p.url)?.key));
  if (taken) throw new ApiError(409, "profile_taken", `Someone else already claimed @${taken.handle} on ${CREATOR_PLATFORM_NAMES[taken.platform]}. Use Get help if it's yours.`);
  state.creator = { ...current, code, socialUrl, videoUrl, profiles: profiles.map(({ key: _key, ...p }) => p), status: "pending",
    appliedAt: current.status === "pending" ? current.appliedAt : new Date().toISOString(), declineReason: null };
  state.creatorStatus = "pending"; save(state); return structuredClone(state.creator);
}
export function mockWithdrawCreator(state: MockState): CreatorMe {
  if (mockCreatorMe(state).status !== "pending") throw creatorState();
  delete state.creator; state.creatorStatus = "offer"; save(state); return mockCreatorMe(state);
}
export function mockAddCreatorVideo(state: MockState, input: AddCreatorVideo): CreatorMe {
  const current = mockCreatorMe(state);
  if (!["approved", "ended"].includes(current.status)) throw creatorState();
  const url = validateUrl(input.url, "video"); videoOwner(url, current.profiles); rememberVideos(state, "self", current); checkVideo(state, url);
  const now = Date.now(); recordVideo(state, "self", url, now, current.profiles);
  state.creator = { ...current, status: "approved", activeUntil: new Date(Math.max(Date.parse(current.activeUntil!), now + CREATORS.weekDays * DAY)).toISOString(), videos: videoList(state, "self") };
  state.creatorStatus = "approved"; save(state); return structuredClone(state.creator);
}
export function mockOpsCreator(state: MockState, user: string, input: OpsCreator): CreatorMe {
  const report = state.opsCreators ??= mockOpsCreators(), now = Date.now();
  const pending = report.pending.find(row => row.id === user), row = report.creators.find(row => row.id === user);
  const saved = state.opsCreatorAccounts?.[user];
  if (!pending && !row && !saved) throw new ApiError(404, "not_found", "Creator application not found.");
  const current: CreatorMe = saved ?? { ...mockCreatorMe({ ...state, creator: undefined, creatorStatus: pending ? "pending" : row!.status as CreatorMe["status"] }),
    profiles: pending?.profiles ?? row!.profiles,
    code: pending?.code ?? row!.code, socialUrl: pending?.social_url ?? null, videoUrl: pending?.video_url ?? null,
    link: row && ["approved", "ended"].includes(row.status) ? `https://bots.camelai.com/r/${row.code}` : null,
    appliedAt: pending?.applied_at ?? row!.approved_at, activeUntil: row?.active_until ?? null, videos: videoList(state, user) };
  if (current.status === "removed" && (input.action === "approve" || input.action === "extend"))
    throw new ApiError(409, "creator_state", "Removed accounts can't be approved again.");
  if (input.action === "approve" && ["approved", "ended"].includes(current.status)
    || input.action === "decline" && current.status !== "pending"
    || input.action === "extend" && !["approved", "ended"].includes(current.status)
    || input.action === "remove" && current.status === "removed") throw creatorState();
  let updated: CreatorMe;
  if (input.action === "reject_video") {
    const reason = input.reason ?? "other";
    if (!VIDEO_REASONS.includes(reason as typeof VIDEO_REASONS[number])) throw new ApiError(400, "bad_reason", "Choose a listed video rejection reason.");
    const video = videos(state).find(v => v.id === input.video);
    if (!video) throw new ApiError(404, "not_found", "Creator video not found.");
    if (video.creator !== user || video.rejected) throw creatorState();
    video.rejected = true; video.reason = reason as typeof VIDEO_REASONS[number];
    const remaining = videos(state).filter(v => v.creator === user && !v.rejected);
    const until = Math.min(Date.parse(current.activeUntil!), remaining.length ? Math.max(...remaining.map(v => Date.parse(v.addedAt))) + CREATORS.weekDays * DAY : now);
    const approved = ["approved", "ended"].includes(current.status);
    updated = { ...current, videos: videoList(state, user), activeUntil: approved ? new Date(until).toISOString() : current.activeUntil,
      status: approved ? until > now ? "approved" : "ended" : current.status };
  } else {
    const status = input.action === "approve" || input.action === "extend" ? "approved" : input.action === "decline" ? "declined" : "removed";
    const code = creatorCode(input.action === "approve" ? input.code ?? current.code! : current.code!);
    if (input.action === "approve") checkCode(state, code, user);
    if (input.action === "extend" && (!Number.isSafeInteger(input.days) || input.days! <= 0)) throw new ApiError(400, "bad_days", "Give a positive whole number of days.");
    if (input.action === "approve" && current.videoUrl && !videos(state).some(v => creatorVideoKey(v.url) === creatorVideoKey(current.videoUrl!))) recordVideo(state, user, current.videoUrl, now, current.profiles);
    updated = { ...current, status, code, profiles: status === "removed" ? [] : current.profiles, link: status === "approved" ? `https://bots.camelai.com/r/${code}` : null,
      activeUntil: input.action === "extend" ? new Date(Math.max(now, current.activeUntil ? Date.parse(current.activeUntil) : now) + input.days! * DAY).toISOString() : status === "approved" ? new Date(now + CREATORS.weekDays * DAY).toISOString() : null,
      videos: videoList(state, user), declineReason: status === "declined" ? (input.reason ?? "other") as CreatorMe["declineReason"] : null };
  }
  (state.opsCreatorAccounts ??= {})[user] = updated;
  if (updated.status !== "pending") report.pending = report.pending.filter(row => row.id !== user);
  if (!["declined", "pending"].includes(updated.status)) {
    const valid = videos(state).filter(v => v.creator === user && !v.rejected);
    const next = { id: user, profiles: updated.profiles, name: pending?.name ?? row?.name ?? user, status: updated.status, code: updated.code!,
      approved_at: input.action === "approve" ? new Date(now).toISOString() : row?.approved_at ?? null,
      active_until: updated.activeUntil, limits_on: updated.status === "approved", views: row?.views ?? 0, signups: row?.signups ?? 0,
      videos: valid.length, last_video_at: valid.map(v => v.addedAt).sort().at(-1) ?? null,
      messaged: row?.messaged ?? 0, makers: row?.makers ?? 0, ai_usd_30d: row?.ai_usd_30d ?? 0, flags: row?.flags ?? [], team: row?.team ?? pending?.team ?? false };
    report.creators = [...report.creators.filter(row => row.id !== user), next];
  }
  report.recent_videos = videos(state).filter(v => v.creator !== "self" && Date.parse(v.addedAt) >= now - 14 * DAY)
    .sort((a, b) => b.addedAt.localeCompare(a.addedAt) || Number(b.id) - Number(a.id)).slice(0, 200).map(v => {
      const account = report.creators.find(c => c.id === v.creator);
      return { id: v.id, creator: v.creator, name: account?.name ?? v.creator, code: account?.code ?? "", url: v.url, added_at: v.addedAt, rejected: v.rejected, author: v.author, author_check: v.authorCheck };
    });
  Object.assign(report.summary, { pending: report.pending.length, active: report.creators.filter(row => row.status === "approved").length,
    ended: report.creators.filter(row => row.status === "ended").length, removed: report.creators.filter(row => row.status === "removed").length });
  save(state); return structuredClone(updated);
}
export function mockOpsCreators(): OpsCreators {
  const now = Date.now(), at = (days: number) => new Date(now + days * DAY).toISOString();
  return { summary: { pending: 1, active: 1, ended: 1, removed: 0, signups_30d: 9, makers_30d: 2, ai_usd_30d: 24.8, usd_per_maker_30d: 12.4 },
    pending: [{ id: "creator-pending", name: "Mira", applied_at: at(-1), code: "MIRA", social_url: "https://www.youtube.com/@mira", profiles: [{ platform: "youtube", handle: "mira", url: "https://www.youtube.com/@mira" }], video_author: null, video_check: "unchecked",
      video_url: "https://www.youtube.com/watch?v=camelbot", joined: at(-20), active_days: 8, live_bots: 2, people_reached_7d: 18, discord_account_days: 560, team: false }],
    creators: [
      { id: "creator-sky", name: "Sky", profiles: [{ platform: "youtube", handle: "sky", url: "https://www.youtube.com/@sky" }], status: "approved", code: "SKY", approved_at: at(-12), active_until: at(5), limits_on: true, views: 41,
        videos: 2, last_video_at: at(-2), signups: 6, messaged: 4, makers: 2, ai_usd_30d: 18.4, flags: [], team: false },
      { id: "creator-ended", name: "Quill", profiles: [{ platform: "youtube", handle: "quill", url: "https://www.youtube.com/@quill" }], status: "ended", code: "QUILL", approved_at: at(-35), active_until: at(-5), limits_on: false, views: 23,
        videos: 1, last_video_at: at(-12), signups: 3, messaged: 1, makers: 0, ai_usd_30d: 6.4, flags: ["team"], team: true },
    ], recent_videos: [
      { id: "4", creator: "creator-sky", name: "Sky", code: "SKY", url: "https://www.youtube.com/@sky/shorts/sky-new", author: "sky", author_check: "link", added_at: at(-2), rejected: false },
      { id: "3", creator: "creator-sky", name: "Sky", code: "SKY", url: "https://www.youtube.com/watch?v=sky-rejected", author: null, author_check: "unchecked", added_at: at(-4), rejected: true },
      { id: "2", creator: "creator-ended", name: "Quill", code: "QUILL", url: "https://www.youtube.com/@quill/shorts/quill", author: "quill", author_check: "link", added_at: at(-12), rejected: false },
      { id: "1", creator: "creator-sky", name: "Sky", code: "SKY", url: "https://www.youtube.com/@sky/shorts/sky-first", author: "sky", author_check: "link", added_at: at(-12), rejected: false },
    ] };
}
