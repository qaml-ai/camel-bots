import { CREATORS, CREATOR_PLATFORM_NAMES, creatorProfile, videoAccount, type CreatorProfile, CREATOR_CODE, CREATOR_DAILY_CREDITS, CREATOR_NOTE_MAX, DECLINE_REASONS, RESERVED_CREATOR_CODES, VIDEO_REASONS, creatorCode, creatorLink, creatorNote, creatorVideoKey, discordProfileUrl } from "@shared/creators";
import { ApiError, videoState, type AddCreatorVideo, type ApplyCreator, type CreatorCodeCheck, type CreatorMe, type OpsCreator, type OpsCreators } from "../types";
import { save, type MockState } from "./db";

const DAY = 86_400_000;
const profileDetails = ({ platform, handle, url }: CreatorMe["profiles"][number]) => ({ platform, handle, url });
const profileTaken = (profile: CreatorMe["profiles"][number], account?: ReturnType<typeof videoAccount>) => {
  const detected = account && creatorProfile(account.platform, account.handle);
  const details = detected && detected.key === creatorProfile(profile.platform, profile.url)?.key ? detected : profile;
  return new ApiError(409, "profile_taken", `Someone else already claimed @${profile.handle} on ${CREATOR_PLATFORM_NAMES[profile.platform]}. Use Get help if it's yours.`, undefined, profileDetails(details));
};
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
    || [...report.pending, ...report.declined, ...report.creators].some(c => c.id !== user && c.code === code)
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
type MockVideo = NonNullable<MockState["creatorVideos"]>[number];
const newProfile = (video: MockVideo) => {
  if (!video.newProfileKey || !video.author) return null;
  const profile = creatorProfile(video.newProfileKey.split(":", 1)[0] as CreatorProfile["platform"], video.author);
  return profile ? profileDetails(profile) : null;
};
function reportVideos(report: OpsCreators): MockVideo[] {
  const all: MockVideo[] = report.recent_videos.map(v => ({ id: v.id, creator: v.creator,
    url: v.url, addedAt: v.added_at, author: v.author, authorCheck: v.author_check, rejected: v.rejected, state: v.state,
    reason: v.reason, note: v.note, newProfileKey: v.new_profile ? creatorProfile(v.new_profile.platform, v.new_profile.url)!.key : null, decidedAt: v.decided_at, decidedBy: v.decided_by }));
  // A waiting video and its comparisons can be older than the recent list's fourteen days.
  for (const video of report.waiting_videos) {
    if (!all.some(v => v.id === video.id)) all.push({ id: video.id, creator: video.creator, url: video.url, addedAt: video.added_at,
      newProfileKey: video.new_profile ? creatorProfile(video.new_profile.platform, video.new_profile.url)!.key : null, author: video.author, authorCheck: video.author_check, state: "waiting", rejected: false, reason: null, note: null });
    for (const previous of video.previous) if (!all.some(v => v.id === previous.id)) all.push({ id: previous.id, creator: video.creator,
      url: previous.url, addedAt: previous.added_at, author: null, authorCheck: "unchecked", state: "approved", rejected: false, reason: null, note: null });
  }
  return all;
}
function videos(state: MockState) {
  return state.creatorVideos ??= reportVideos(state.opsCreators ?? mockOpsCreators());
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
  .map(({ creator: _creator, newProfileKey: _key, decidedAt: _at, decidedBy: _by, ...video }) => ({ ...video, newProfile: newProfile({ newProfileKey: _key, author: video.author } as MockVideo) }));
const held = (activeUntil: string | null, list: CreatorMe["videos"], now: number) => activeUntil !== null
  && Date.parse(activeUntil) <= now && list.some(v => videoState(v) === "waiting" && Date.parse(v.addedAt) < Date.parse(activeUntil));
function currentStatus(current: CreatorMe, list = current.videos, now = Date.now()): CreatorMe {
  if (["approved", "ended"].includes(current.status)) current.status = Date.parse(current.activeUntil!) > now || held(current.activeUntil, list, now) ? "approved" : "ended";
  return current;
}
function refreshReport(report: OpsCreators, all: MockVideo[], now: number) {
  for (const row of report.creators) {
    const list = all.filter(v => v.creator === row.id), approved = list.filter(v => videoState(v) === "approved");
    const reviewable = ["approved", "ended"].includes(row.status);
    row.held = reviewable && held(row.active_until, list, now);
    row.waiting = list.some(v => videoState(v) === "waiting");
    if (reviewable) row.status = Date.parse(row.active_until!) > now || row.held ? "approved" : "ended";
    row.limits_on = row.status === "approved";
    row.profiles = row.profiles.map(p => ({ ...p, waiting: list.some(v => videoState(v) === "waiting" && v.newProfileKey === creatorProfile(p.platform, p.url)?.key) }));
    row.videos = approved.length;
    row.last_video_at = approved.map(v => v.addedAt).sort().at(-1) ?? null;
    row.history = [...list].sort((a, b) => b.addedAt.localeCompare(a.addedAt) || Number(b.id) - Number(a.id)).slice(0, 5)
      .map(v => ({ id: v.id, url: v.url, added_at: v.addedAt, state: videoState(v), reason: v.reason, note: v.note, new_profile: newProfile(v) }));
  }
  report.waiting_videos = all.filter(v => videoState(v) === "waiting")
    .sort((a, b) => a.addedAt.localeCompare(b.addedAt) || Number(a.id) - Number(b.id)).flatMap(v => {
      const row = report.creators.find(c => c.id === v.creator && ["approved", "ended"].includes(c.status));
      if (!row) return [];
      const previous = all.filter(p => p.creator === v.creator && videoState(p) === "approved")
        .sort((a, b) => b.addedAt.localeCompare(a.addedAt) || Number(b.id) - Number(a.id)).slice(0, 3)
        .map(p => ({ id: p.id, url: p.url, added_at: p.addedAt }));
      return [{ id: v.id, creator: v.creator, name: row.name, username: row.username, discord_url: discordProfileUrl(v.creator), code: row.code,
        url: v.url, added_at: v.addedAt, new_profile: newProfile(v), author: v.author, author_check: v.authorCheck, active_until: row.active_until, held: row.held, previous }];
    });
  report.recent_videos = all.filter(v => report.creators.some(c => c.id === v.creator) && Date.parse(v.addedAt) >= now - 14 * DAY)
    .sort((a, b) => b.addedAt.localeCompare(a.addedAt) || Number(b.id) - Number(a.id)).slice(0, 200).map(v => {
      const row = report.creators.find(c => c.id === v.creator)!;
      const state = videoState(v);
      return { id: v.id, creator: v.creator, name: row.name, username: row.username, discord_url: discordProfileUrl(v.creator), code: row.code,
        url: v.url, added_at: v.addedAt, rejected: state === "rejected", state, reason: v.reason, note: v.note,
        decided_at: v.decidedAt ?? (state === "waiting" ? null : v.addedAt), decided_by: state === "waiting" ? null : v.decidedBy ?? "Mock team",
        new_profile: newProfile(v), author: v.author, author_check: v.authorCheck };
    });
  report.declined.sort((a, b) => (b.decided_at ?? "").localeCompare(a.decided_at ?? ""));
  Object.assign(report.summary, { pending: report.pending.length, videos_waiting: report.waiting_videos.length, declined: report.declined.length,
    active: report.creators.filter(row => row.status === "approved").length, ended: report.creators.filter(row => row.status === "ended").length,
    removed: report.creators.filter(row => row.status === "removed").length });
}
function videoOwner(url: string, profiles: CreatorMe["profiles"]) {
  const account = videoAccount(url);
  if (!account || !creatorProfile(account.platform, account.handle)) return { author: account?.handle ?? null, authorCheck: "unchecked" as const };
  const claims = profiles.filter(p => p.platform === account.platform);
  if (claims.some(p => p.handle.includes("/"))) return { author: account.handle, authorCheck: "unchecked" as const };
  if (!claims.some(p => creatorProfile(p.platform, p.url)?.key === `${account.platform}:${account.handle.toLowerCase()}`))
    throw new ApiError(400, "video_not_yours", `That video is from @${account.handle} on ${CREATOR_PLATFORM_NAMES[account.platform]}, not one of your profiles.`, undefined, profileDetails(creatorProfile(account.platform, account.handle)!));
  return { author: account.handle, authorCheck: "link" as const };
}
function claimedProfiles(state: MockState): CreatorMe["profiles"] {
  const report = state.opsCreators ?? mockOpsCreators();
  return [...report.pending, ...report.declined, ...report.creators].filter(c => c.id !== "self" && !state.opsCreatorAccounts?.[c.id]).flatMap(c => c.profiles)
    .concat(Object.entries(state.opsCreatorAccounts ?? {}).filter(([id]) => id !== "self").flatMap(([, c]) => c.profiles));
}
function recordVideo(state: MockState, user: string, url: string, now: number, profiles: CreatorMe["profiles"], stateOfVideo: "waiting" | "approved", note: string | null = null, addedProfile: string | null = null) {
  const all = videos(state), id = String(Math.max(0, ...all.map(v => Number(v.id))) + 1);
  all.push({ id, creator: user, url, newProfileKey: addedProfile, ...videoOwner(url, profiles), addedAt: new Date(now).toISOString(), rejected: false, reason: null,
    state: stateOfVideo, note, decidedAt: stateOfVideo === "approved" ? new Date(now).toISOString() : null, decidedBy: stateOfVideo === "approved" ? "Mock team" : null });
}
export function mockCreatorMe(state: MockState): CreatorMe {
  if (state.creator) {
    const current = structuredClone(state.creator);
    const list = state.creatorVideos?.filter(v => v.creator === "self");
    return currentStatus(current, list?.length ? list : current.videos);
  }
  const status = state.creatorStatus ?? "locked", applied = !["locked", "offer"].includes(status), approved = status === "approved" || status === "ended";
  const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
  const me: CreatorMe = { enabled: true, status, activeDays: status === "locked" ? 2 : 6, needDays: CREATORS.minActiveDays, live: true,
    code: applied ? "SKY" : null, link: approved ? "https://bots.camelai.com/r/SKY" : null,
    profiles: applied && status !== "removed" ? [creatorProfile("tiktok", "sky")!].map(({ key: _key, ...p }) => p) : [],
    socialUrl: applied ? "https://www.tiktok.com/@sky" : null, videoUrl: applied ? "https://www.tiktok.com/@sky/video/12345" : null,
    appliedAt: applied ? at(-12) : null, activeUntil: approved ? at(status === "ended" ? -1 : 5) : null,
    declineReason: status === "declined" ? "not_about_camelbot" : null, declineNote: status === "declined" ? "Show how you use camelBot in your next video." : null, suggestedCode: "ROWAN",
    videos: approved ? [
      { id: "103", url: "https://www.youtube.com/watch?v=self-new", author: null, authorCheck: "unchecked", addedAt: at(status === "ended" ? -8 : -2), rejected: false, state: "approved", reason: null, note: "Thanks for showing how your bot works." },
      { id: "102", url: "https://www.youtube.com/watch?v=self-rejected", author: null, authorCheck: "unchecked", addedAt: at(-10), rejected: true, state: "rejected", reason: "not_new", note: "This is the same video as last week. Please add a new one." },
      { id: "101", url: "https://www.tiktok.com/@sky/video/12345", author: "sky", authorCheck: "link", addedAt: at(-12), rejected: false, state: "approved", reason: null, note: null },
    ] : [],
    stats: approved ? { views: 41, signups: 6, makers: 2 } : { views: 0, signups: 0, makers: 0 }, dailyCredits: CREATOR_DAILY_CREDITS };
  return approved ? withVideoScene(me, at) : me;
}

/**
 * `?mockCreatorVideo=waiting`: a new video waiting for the team; `held`: the same, added before a date that has now
 * passed (limits stay on); `many`: the ten newest videos the page gets, to see a long history.
 */
function withVideoScene(me: CreatorMe, at: (days: number) => string): CreatorMe {
  const scene = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("mockCreatorVideo");
  const waiting = { id: "104", url: "https://www.tiktok.com/@sky/video/67890", author: "sky", authorCheck: "link" as const, rejected: false, state: "waiting" as const, reason: null, note: null };
  if (scene === "waiting") return { ...me, status: "approved", activeUntil: at(4), videos: [{ ...waiting, addedAt: at(-0.1) }, ...me.videos] };
  if (scene === "held") return { ...me, status: "approved", activeUntil: at(-0.3), videos: [{ ...waiting, addedAt: at(-0.6) }, ...me.videos] };
  if (scene !== "many") return me;
  const notes = ["Great hook in the first second.", null, "Show the bot replying in a real server next time.", null, "Love the voice demo!"];
  const videos = Array.from({ length: 10 }, (_, i) => ({
    id: String(200 - i), url: `https://www.tiktok.com/@sky/video/${7000 + i}`, author: "sky", authorCheck: "link" as const, addedAt: at(-1 - i * 7),
    rejected: i === 3, state: i === 3 ? "rejected" as const : "approved" as const, reason: i === 3 ? "not_new" as const : null, note: i === 3 ? "This one repeats your last video." : notes[i % notes.length],
  }));
  return { ...me, videos };
}
export function mockApplyCreator(state: MockState, input: ApplyCreator): CreatorMe {
  const current = mockCreatorMe(state);
  if (current.status === "removed") throw new ApiError(403, "creator_removed", "Your creator account was removed.");
  if (!["locked", "offer", "pending", "declined"].includes(current.status)) throw new ApiError(409, "already_applied", "You already applied.");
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
  try { videoOwner(videoUrl, profiles); } catch (error) {
    // As on the server: an account another creator has is taken, not "add it to your profiles".
    const account = videoAccount(videoUrl), profile = account && creatorProfile(account.platform, account.handle);
    if (profile && claimedProfiles(state).some(p => creatorProfile(p.platform, p.url)?.key === profile.key)) throw profileTaken(profileDetails(profile));
    throw error;
  }
  const code = creatorCode(input.code); checkCode(state, code);
  if (!input.disclosure) throw new ApiError(400, "no_disclosure", "Agree to disclose sponsorship.");
  const taken = claimedProfiles(state).find(p => profiles.some(claim => claim.key === creatorProfile(p.platform, p.url)?.key));
  if (taken) throw profileTaken(taken, videoAccount(videoUrl));
  state.creator = { ...current, code, socialUrl, videoUrl, profiles: profiles.map(({ key: _key, ...p }) => p), status: "pending",
    appliedAt: current.status === "pending" ? current.appliedAt : new Date().toISOString(), declineReason: null, declineNote: null };
  state.creatorStatus = "pending"; save(state); return structuredClone(state.creator);
}
export function mockWithdrawCreator(state: MockState): CreatorMe {
  if (mockCreatorMe(state).status !== "pending") throw creatorState();
  delete state.creator; state.creatorStatus = "offer"; save(state); return mockCreatorMe(state);
}
export function mockAddCreatorVideo(state: MockState, input: AddCreatorVideo): CreatorMe {
  const current = mockCreatorMe(state);
  if (!["approved", "ended"].includes(current.status)) throw creatorState();
  const url = validateUrl(input.url, "video");
  if (current.videos.some(v => videoState(v) === "waiting") || state.creatorVideos?.some(v => v.creator === "self" && videoState(v) === "waiting"))
    throw new ApiError(409, "video_waiting", "Your last video is still waiting for us. You can add the next one once we've watched it.");
  if ([...(state.creatorVideos ?? reportVideos(state.opsCreators ?? mockOpsCreators())), ...current.videos].some(v => creatorVideoKey(v.url) === creatorVideoKey(url)))
    throw new ApiError(409, "video_used", "That video has already been added. Add a new one.");
  const account = videoAccount(url), claims = current.profiles.filter(p => p.platform === account?.platform);
  const profile = account && creatorProfile(account.platform, account.handle);
  let addedProfile: string | null = null;
  if (profile && !claims.some(p => p.handle.includes("/") || creatorProfile(p.platform, p.url)?.key === profile.key)) {
    if (claimedProfiles(state).some(p => creatorProfile(p.platform, p.url)?.key === profile.key)) throw profileTaken(profileDetails(profile));
    if (input.profile !== profile.key) throw new ApiError(409, "video_new_profile",
      `That video is from @${profile.handle} on ${CREATOR_PLATFORM_NAMES[profile.platform]}. Add it to your profiles to use it.`, undefined, profileDetails(profile));
    current.profiles.push(profileDetails(profile));
    addedProfile = profile.key;
  }
  rememberVideos(state, "self", current);
  const now = Date.now(); recordVideo(state, "self", url, now, current.profiles, "waiting", null, addedProfile);
  state.creator = currentStatus({ ...current, videos: videoList(state, "self") });
  state.creatorStatus = state.creator.status;
  if (state.opsCreatorAccounts?.self) state.opsCreatorAccounts.self = state.creator;
  if (state.opsCreators) {
    const row = state.opsCreators.creators.find(c => c.id === "self");
    if (row) row.profiles = current.profiles.map(p => ({ ...p, waiting: false }));
    refreshReport(state.opsCreators, videos(state), now);
  }
  save(state); return structuredClone(state.creator);
}
export function mockOpsCreator(state: MockState, user: string, input: OpsCreator): CreatorMe {
  const report = state.opsCreators ??= mockOpsCreators(), now = Date.now();
  const pending = report.pending.find(row => row.id === user), row = report.creators.find(row => row.id === user);
  const declined = report.declined.find(row => row.id === user), person = pending ?? row ?? declined;
  const saved = user === "self" ? mockCreatorMe(state) : state.opsCreatorAccounts?.[user];
  if (!person && !saved) throw new ApiError(404, "not_found", "Creator application not found.");
  if (user === "self") rememberVideos(state, user, saved!);
  const current = currentStatus(structuredClone(saved ?? {
    ...mockCreatorMe({ ...state, creator: undefined, creatorStatus: pending ? "pending" : declined ? "declined" : row!.status as CreatorMe["status"] }),
    profiles: person!.profiles, code: person!.code, socialUrl: pending?.social_url ?? declined?.profiles[0]?.url ?? null,
    videoUrl: pending?.video_url ?? declined?.video_url ?? null,
    link: row && ["approved", "ended"].includes(row.status) ? `https://bots.camelai.com/r/${row.code}` : null,
    appliedAt: pending?.applied_at ?? declined?.applied_at ?? row!.approved_at, activeUntil: row?.active_until ?? null,
    declineReason: declined?.reason ?? null, declineNote: declined?.note ?? null,
  }), videos(state).filter(v => v.creator === user), now);
  current.videos = videoList(state, user);
  if ((input.note?.length ?? 0) > CREATOR_NOTE_MAX) throw new ApiError(400, "bad_note", `Keep the note to ${CREATOR_NOTE_MAX} characters.`);
  const note = creatorNote(input.note);
  if (current.status === "removed" && (input.action === "approve" || input.action === "extend"))
    throw new ApiError(409, "creator_state", "Removed accounts can't be approved again.");
  if (input.action === "approve" && ["approved", "ended"].includes(current.status)
    || input.action === "decline" && current.status !== "pending"
    || input.action === "extend" && !["approved", "ended"].includes(current.status)
    || input.action === "remove" && current.status === "removed") throw creatorState();
  let updated: CreatorMe;
  if (input.action === "approve_video" || input.action === "reject_video") {
    const reason = input.reason ?? "other";
    if (input.action === "reject_video" && !VIDEO_REASONS.includes(reason as typeof VIDEO_REASONS[number])) throw new ApiError(400, "bad_reason", "Choose a listed video rejection reason.");
    const video = videos(state).find(v => v.id === input.video);
    if (!video) throw new ApiError(404, "not_found", "Creator video not found.");
    const previousState = videoState(video), approving = input.action === "approve_video";
    if (video.creator !== user || (approving ? previousState !== "waiting" || !["approved", "ended"].includes(current.status) : previousState === "rejected")) throw creatorState();
    if (!approving && video.newProfileKey && (previousState === "waiting" || reason === "not_yours"))
      current.profiles = current.profiles.filter(p => creatorProfile(p.platform, p.url)?.key !== video.newProfileKey);
    video.state = approving ? "approved" : "rejected"; video.rejected = !approving;
    video.reason = approving ? null : reason as typeof VIDEO_REASONS[number]; video.note = note;
    video.decidedAt = new Date(now).toISOString(); video.decidedBy = "Mock team";
    let activeUntil = current.activeUntil;
    if (approving) activeUntil = new Date(Math.max(current.activeUntil ? Date.parse(current.activeUntil) : now, now + CREATORS.weekDays * DAY)).toISOString();
    else if (previousState === "approved" && current.activeUntil) {
      const remaining = videos(state).filter(v => v.creator === user && videoState(v) === "approved");
      const until = Math.min(Date.parse(current.activeUntil), remaining.length ? Math.max(...remaining.map(v => Date.parse(v.decidedAt ?? v.addedAt))) + CREATORS.weekDays * DAY : now);
      activeUntil = new Date(until).toISOString();
    }
    updated = currentStatus({ ...current, videos: videoList(state, user), activeUntil }, videos(state).filter(v => v.creator === user), now);
  } else {
    const status = input.action === "approve" || input.action === "extend" ? "approved" : input.action === "decline" ? "declined" : "removed";
    const code = creatorCode(input.action === "approve" ? input.code ?? current.code! : current.code!);
    if (input.action === "approve") checkCode(state, code, user);
    if (input.action === "extend" && (!Number.isSafeInteger(input.days) || input.days! <= 0)) throw new ApiError(400, "bad_days", "Give a positive whole number of days.");
    if (input.action === "decline" && !DECLINE_REASONS.includes((input.reason ?? "other") as typeof DECLINE_REASONS[number])) throw new ApiError(400, "bad_reason", "Choose a listed application rejection reason.");
    if (input.action === "approve" && current.videoUrl && !videos(state).some(v => creatorVideoKey(v.url) === creatorVideoKey(current.videoUrl!))) recordVideo(state, user, current.videoUrl, now, current.profiles, "approved", note);
    updated = { ...current, status, code, profiles: status === "removed" ? [] : current.profiles, link: status === "approved" ? `https://bots.camelai.com/r/${code}` : null,
      activeUntil: input.action === "extend" ? new Date(Math.max(now, current.activeUntil ? Date.parse(current.activeUntil) : now) + input.days! * DAY).toISOString() : status === "approved" ? new Date(now + CREATORS.weekDays * DAY).toISOString() : null,
      videos: videoList(state, user), declineReason: status === "declined" ? (input.reason ?? "other") as CreatorMe["declineReason"] : null,
      declineNote: status === "declined" ? note : null };
  }
  (state.opsCreatorAccounts ??= {})[user] = updated;
  if (user === "self") { state.creator = updated; state.creatorStatus = updated.status; }
  if (updated.status !== "pending") report.pending = report.pending.filter(row => row.id !== user);
  report.declined = report.declined.filter(row => row.id !== user);
  if (updated.status === "declined") {
    const owner = current.videoUrl ? videoOwner(current.videoUrl, current.profiles) : { author: null, authorCheck: "unchecked" as const };
    report.declined.push({ id: user, name: person?.name ?? user, username: person?.username ?? null, discord_url: discordProfileUrl(user),
      applied_at: updated.appliedAt!, decided_at: new Date(now).toISOString(), decided_by: "Mock team", reason: updated.declineReason!, note: updated.declineNote,
      code: updated.code!, video_url: updated.videoUrl!, profiles: updated.profiles, video_author: owner.author, video_check: owner.authorCheck });
  }
  if (!["declined", "pending"].includes(updated.status)) {
    const next = { id: user, profiles: updated.profiles.map(p => ({ ...p, waiting: false })), name: person?.name ?? user, username: person?.username ?? null, discord_url: discordProfileUrl(user), status: updated.status, code: updated.code!,
      approved_at: input.action === "approve" ? new Date(now).toISOString() : row?.approved_at ?? null,
      active_until: updated.activeUntil, limits_on: updated.status === "approved", held: false, waiting: false, views: row?.views ?? 0, signups: row?.signups ?? 0,
      videos: 0, last_video_at: null, history: [],
      messaged: row?.messaged ?? 0, makers: row?.makers ?? 0, ai_usd_30d: row?.ai_usd_30d ?? 0, flags: row?.flags ?? [], team: row?.team ?? pending?.team ?? false };
    report.creators = [...report.creators.filter(row => row.id !== user), next];
  }
  refreshReport(report, videos(state), now);
  save(state); return structuredClone(updated);
}
export function mockOpsCreators(): OpsCreators {
  const now = Date.now(), at = (days: number) => new Date(now + days * DAY).toISOString();
  const nova = "1389386020373659750", jun = "1389386020373659751";
  const person = (id: string, username: string) => ({ username, discord_url: discordProfileUrl(id) });
  const report: OpsCreators = { summary: { pending: 1, videos_waiting: 2, declined: 1, active: 2, ended: 1, removed: 0, signups_30d: 9, makers_30d: 2, ai_usd_30d: 24.8, usd_per_maker_30d: 12.4 },
    pending: [{ id: "creator-pending", name: "Mira", ...person("creator-pending", "mira"), applied_at: at(-1), code: "MIRA", social_url: "https://www.youtube.com/@mira", profiles: [{ platform: "youtube", handle: "mira", url: "https://www.youtube.com/@mira" }], video_author: null, video_check: "unchecked",
      video_url: "https://www.youtube.com/watch?v=camelbot", joined: at(-20), active_days: 8, live_bots: 2, people_reached_7d: 18, discord_account_days: 560, team: false }],
    declined: [{ id: jun, name: "Jun", ...person(jun, "jun.makes"), applied_at: at(-4), decided_at: at(-3), decided_by: "Mock team", reason: "not_about_camelbot",
      note: "Please show the bot you made with camelBot and how people use it.", code: "JUN", video_url: "https://www.youtube.com/watch?v=jun-application",
      profiles: [{ platform: "youtube", handle: "jun", url: "https://www.youtube.com/@jun" }, { platform: "tiktok", handle: "someoneelse", url: "https://www.tiktok.com/@someoneelse" }], video_author: null, video_check: "unchecked" }],
    creators: [
      { id: "creator-sky", name: "Sky", ...person("creator-sky", "sky"), held: false, waiting: true, profiles: [{ waiting: false, platform: "youtube", handle: "sky", url: "https://www.youtube.com/@sky" }], status: "approved", code: "SKY", approved_at: at(-12), active_until: at(5), limits_on: true, views: 41, history: [],
        videos: 2, last_video_at: at(-2), signups: 6, messaged: 4, makers: 2, ai_usd_30d: 18.4, flags: [], team: false },
      { id: "creator-ended", name: "Quill", ...person("creator-ended", "quill"), held: false, waiting: false, profiles: [{ waiting: false, platform: "youtube", handle: "quill", url: "https://www.youtube.com/@quill" }], status: "ended", code: "QUILL", approved_at: at(-35), active_until: at(-5), limits_on: false, views: 23, history: [],
        videos: 1, last_video_at: at(-12), signups: 3, messaged: 1, makers: 0, ai_usd_30d: 6.4, flags: ["team"], team: true },
      { id: nova, name: "Nova", ...person(nova, "nova.builds"), held: true, waiting: true, profiles: [{ waiting: false, platform: "youtube", handle: "nova", url: "https://www.youtube.com/@nova" }],
        status: "approved", code: "NOVA", approved_at: at(-8), active_until: at(-1), limits_on: true, views: 0, videos: 1, last_video_at: at(-8), signups: 0, history: [],
        messaged: 0, makers: 0, ai_usd_30d: 0, flags: [], team: false },
    ], waiting_videos: [], recent_videos: [] };
  const fixtureVideo = (id: string, creator: string, url: string, days: number, state: "waiting" | "approved" | "rejected", note: string | null = null): MockVideo => ({
    id, creator, url, addedAt: at(days), ...videoOwner(url, report.creators.find(c => c.id === creator)!.profiles), state, rejected: state === "rejected",
    reason: state === "rejected" ? "not_new" : null, note, decidedAt: state === "waiting" ? null : at(days), decidedBy: state === "waiting" ? null : "Mock team",
  });
  refreshReport(report, [
    fixtureVideo("7", "creator-sky", "https://www.youtube.com/@sky/shorts/sky-waiting", -0.5, "waiting"),
    fixtureVideo("6", nova, "https://www.youtube.com/@nova/shorts/nova-waiting", -2, "waiting"),
    fixtureVideo("5", nova, "https://www.youtube.com/@nova/shorts/nova-first", -8, "approved"),
    fixtureVideo("4", "creator-sky", "https://www.youtube.com/@sky/shorts/sky-new", -2, "approved", "The walkthrough makes it easy to see what your bot does."),
    fixtureVideo("3", "creator-sky", "https://www.youtube.com/watch?v=sky-rejected", -4, "rejected", "This is the same video you added before. Please film a new one."),
    fixtureVideo("2", "creator-ended", "https://www.youtube.com/@quill/shorts/quill", -12, "approved"),
    fixtureVideo("1", "creator-sky", "https://www.youtube.com/@sky/shorts/sky-first", -12, "approved"),
    ...(busy ? busyVideos(report, now) : []),
  ], now);
  if (busy) refreshSummary(report);
  return report;
}

/** `?mockOps=busy`: the tab a few months in, with dozens of creators, queues and decisions, to see it at scale. */
const busy = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mockOps") === "busy";
const NAMES = ["Ari", "Bea", "Cole", "Dani", "Eli", "Fox", "Gia", "Hal", "Ivy", "Jax", "Kai", "Lux", "Max", "Nia", "Oli", "Pax", "Quin", "Rae", "Sol", "Tia",
  "Uma", "Vic", "Wren", "Xan", "Yara", "Zed", "Ash", "Blu", "Cyd", "Dex", "Eve", "Fin", "Gus", "Hux", "Ike", "Joy", "Kit", "Leo", "Moe", "Ned"];
const NOTES = ["Great hook in the first second.", "Show the bot replying in a real server next time.", "Same clip as last week with new music. Please film a new one.",
  "Love the voice bot demo!", "The link can't be opened. Check it's public.", null, null, null];
function busyVideos(report: OpsCreators, now: number): MockVideo[] {
  const at = (days: number) => new Date(now + days * DAY).toISOString();
  const all: MockVideo[] = [];
  let id = 100;
  NAMES.forEach((name, i) => {
    const creator = String(1500000000000000000n + BigInt(i)), handle = name.toLowerCase();
    const weeks = 1 + (i % 6), ended = i % 7 === 3, holding = i % 9 === 4;
    report.creators.push({ id: creator, name, username: `${handle}.makes`, discord_url: discordProfileUrl(creator), held: false, waiting: false,
      profiles: [{ waiting: false, platform: i % 2 ? "tiktok" : "youtube", handle, url: i % 2 ? `https://www.tiktok.com/@${handle}` : `https://www.youtube.com/@${handle}` }],
      status: "approved", code: name.toUpperCase() + (i % 3 ? "" : "TV"), approved_at: at(-7 * weeks - 1), active_until: at(ended ? -3 : holding ? -0.5 : 1 + (i % 6)),
      limits_on: true, views: (i * 37) % 400, videos: 0, last_video_at: null, history: [], signups: (i * 7) % 30, messaged: (i * 5) % 20, makers: i % 6,
      ai_usd_30d: Math.round(((i * 13) % 90) * 10) / 100, flags: i % 11 === 5 ? ["idle_friends"] : [], team: false });
    for (let w = weeks; w >= 1; w--) {
      const days = -7 * w + (i % 3), rejected = (i + w) % 5 === 0;
      const url = i % 2 ? `https://www.tiktok.com/@${handle}/video/${id}` : `https://www.youtube.com/@${handle}/shorts/${handle}-${id}`;
      all.push({ id: String(id++), creator, url, addedAt: at(days), author: handle, authorCheck: "link", state: rejected ? "rejected" : "approved", rejected,
        reason: rejected ? (w % 2 ? "not_new" : "not_about_camelbot") : null, note: NOTES[(i + w) % NOTES.length], decidedAt: at(days + 0.4), decidedBy: w % 2 ? "illiana" : "Miguel" });
    }
    if (i % 3 === 0 || holding) all.push({ id: String(id++), creator, url: `https://www.youtube.com/@${handle}/shorts/${handle}-new`, addedAt: at(holding ? -1 : -0.2 - (i % 4) / 10),
      author: handle, authorCheck: i % 2 ? "unchecked" : "link", state: "waiting", rejected: false, reason: null, note: null, decidedAt: null, decidedBy: null });
  });
  NAMES.slice(0, 12).forEach((name, i) => {
    const pid = String(1600000000000000000n + BigInt(i)), handle = `${name.toLowerCase()}2`;
    report.pending.push({ id: pid, name: `${name} Two`, username: handle, discord_url: discordProfileUrl(pid), applied_at: at(-3 + i / 5), code: `${name.toUpperCase()}2`,
      social_url: `https://www.tiktok.com/@${handle}`, profiles: [{ platform: "tiktok", handle, url: `https://www.tiktok.com/@${handle}` }], video_author: handle, video_check: "link",
      video_url: `https://www.tiktok.com/@${handle}/video/${9000 + i}`, joined: at(-20 - i), active_days: 3 + i, live_bots: 1 + (i % 3), people_reached_7d: i * 4, discord_account_days: 100 + i * 30, team: false });
  });
  NAMES.slice(12, 37).forEach((name, i) => {
    const did = String(1700000000000000000n + BigInt(i)), handle = `${name.toLowerCase()}3`;
    report.declined.push({ id: did, name: `${name} Three`, username: handle, discord_url: discordProfileUrl(did), applied_at: at(-30 + i), decided_at: at(-29 + i), decided_by: i % 2 ? "illiana" : "Miguel",
      reason: (["not_about_camelbot", "not_found", "other"] as const)[i % 3], note: NOTES[i % NOTES.length], code: `${name.toUpperCase()}3`, video_url: `https://www.tiktok.com/@${handle}/video/${8000 + i}`,
      profiles: [{ platform: "tiktok", handle, url: `https://www.tiktok.com/@${handle}` }], video_author: null, video_check: "unchecked" });
  });
  return all;
}
function refreshSummary(report: OpsCreators) {
  Object.assign(report.summary, { pending: report.pending.length, videos_waiting: report.waiting_videos.length, declined: report.declined.length,
    active: report.creators.filter(row => row.status === "approved").length, ended: report.creators.filter(row => row.status === "ended").length });
}
