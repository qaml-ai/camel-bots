import { mockCreatorMe } from "./creators";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { REWARDS } from "@shared/rewards";
import { mockCredits } from "./made-with";
import { addressProblem } from "@/lib/email-code";
import { DESCRIPTION_MAX } from "@/lib/help";
import type { Api } from "../contract";
import { ApiError, HELP_BLOCKING, HELP_TOPICS, meSchema, type HelpRequest, type HelpSent, type Me, type MeEmail, type MeResponse } from "../types";
import { ME, save, type MockState } from "./db";
import { CREATOR_ANNOUNCEMENT, announcementRunning, isWindowAnnouncement } from "@shared/announcements";
import { TIER_LIMITS } from "@shared/tiers";

/**
 * Get help and adding an email, imitated. `?mockEmail=discord` (the default), `added` or `none` is the person's email
 * (kept in the mock's state). A code goes to any address; it's always 123456, and 000000 has expired.
 * `bounce@…` can't be sent one, `limit@example.com` has had too many, and the same address again within a minute is
 * too soon. A help request's id is its own: again with other words, it's a 409 (request_changed). `?mockHelp=fail`
 * fails the first help request (a 500), `?mockHelp=limited` every one (a 429), `?mockHelp=changed` answers the first
 * with that 409. What's sent is pushed to `window.mockHelp`.
 */

export const MOCK_CODE = "123456";
const EXPIRED_CODE = "000000";
const DISCORD_EMAIL: MeEmail = { address: "rowan@example.com", source: "discord" };
const ID_CHARS = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The person's email in the mock: as the address says (`?mockEmail`), else as kept, else Discord's. */
export function mockEmailOf(state: MockState, search: string): MeEmail | null {
  const asked = new URLSearchParams(search).get("mockEmail");
  if (asked === "none") state.email = null;
  else if (asked === "added") state.email = { address: "pat@example.com", source: "added" };
  else if (asked === "discord") state.email = DISCORD_EMAIL;
  return state.email === undefined ? DISCORD_EMAIL : state.email;
}

/**
 * The signed-in person as the server answers /api/me (the address in `email`, where it came from in `emailSource`),
 * with their email as the mock has it.
 */
/** `?mockUnlimited`: a founder's account (the server's src/app/founders.ts), with no plan limits and no AI limit. */
const mockUnlimited = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("mockUnlimited");

export function mockMeResponse(state: MockState, extra: Partial<MeResponse> = {}): MeResponse {
  const email = state.email === undefined ? DISCORD_EMAIL : state.email;
  const earned = (state.redeemedCodes?.length ?? 0) * REWARDS.code.credits + (state.creatorReferred ? REFERRAL_CREDITS : 0);
  const credits = mockCredits(earned);
  const tier = credits?.plan?.tier ?? "free";
  const creator = mockCreatorMe(state);
  return { ...structuredClone(ME), tier, tierLimits: TIER_LIMITS[tier], ...(creator.status === "locked" ? {} : { creator: creator.status }), rewards: (state.rewardsMode ?? "off") !== "off", credits, ...(state.referralsMode && state.referralsMode !== "off" ? { referrals: true } : {}), email: email?.address ?? null, emailSource: email?.source ?? null, termsAgreed: state.termsAgreed ?? true, termsChanged: !(state.termsAgreed ?? true) && !!state.termsChanged, communityCard: mockCommunityCard(state), announcements: mockAnnouncements(state), ownApps: mockOwnApps(state, credits && !mockUnlimited ? tier : null), ...(mockUnlimited ? { unlimited: true } : {}), ...extra };
}
/**
 * Their own apps as /api/me counts them. Plan limits apply only while paid credits are on here (`?mockCredits=0` for
 * Free, `plan` for Plus, `pro`), as plans exist only then; otherwise the limit is null, as when TIER_GATES is off or
 * for a founder (`?mockUnlimited`).
 */
function mockOwnApps(state: MockState, tier: keyof typeof TIER_LIMITS | null): MeResponse["ownApps"] {
  const apps = state.apps.filter((entry) => entry.app.status !== "deleted");
  const used = new Set(state.bots.flatMap((entry) => (entry.bot.app ? [entry.bot.app.id] : [])));
  const unused = apps.filter((entry) => entry.app.status === "ready" && !entry.app.botId && !used.has(entry.app.id)).length;
  return { counted: apps.length, unused, limit: tier ? TIER_LIMITS[tier].maxByobApps : null };
}
/** The announcements as the server says them: the one the address asked for, until it's closed or ends. */
function mockAnnouncements(state: MockState): string[] {
  const announcement = state.announcement;
  if (announcement?.id === CREATOR_ANNOUNCEMENT && mockCreatorMe(state).status !== "offer") return [];
  if (announcement && isWindowAnnouncement(announcement.id) && announcement.actions.includes("shown")) return [];
  return announcement && !announcement.closed && announcementRunning(announcement.id, Date.now()) ? [announcement.id] : [];
}
/** The community card as the server says it: on its bot, until it's closed. */
function mockCommunityCard(state: MockState): MeResponse["communityCard"] {
  const community = state.community;
  return community?.botId && !community.closed ? { botId: community.botId, bucket: community.bucket } : null;
}
/** That answer, read as the real client reads it. */
export const mockMe = (state: MockState, extra: Partial<MeResponse> = {}): Me => meSchema.parse(mockMeResponse(state, extra));

export function mockHelp(state: MockState, latency: () => Promise<unknown>, me: () => Me, search: string): Pick<Api, "requestEmailCode" | "confirmEmailCode" | "sendHelp"> {
  mockEmailOf(state, search);
  save(state);
  const helpMode = new URLSearchParams(search).get("mockHelp");
  let failNext = helpMode === "fail";
  /** The code on its way, as the server keeps the latest live one; and when each address was last sent one. */
  let pending: { address: string; wrong: number } | null = null;
  const lastSent = new Map<string, number>();
  let changedNext = helpMode === "changed";
  /** What each requestId was sent with, and what it made. */
  const sent = new Map<string, { words: string; result: HelpSent }>();
  const wordsOf = (request: HelpRequest) => JSON.stringify([request.topic, request.botId, request.blocking, request.description.trim()]);

  return {
    async requestEmailCode(raw) {
      await latency();
      const address = raw.trim();
      const problem = addressProblem(address);
      if (problem) throw new ApiError(400, "invalid_request", `address: ${problem}`);
      const key = address.toLowerCase();
      if (key.startsWith("bounce@")) throw new ApiError(502, "email_send_failed", "We couldn't send the code. Try again in a moment.");
      if (key === "limit@example.com") throw new ApiError(429, "code_limit", "Too many codes asked for. Try again in 42 min.", 42 * 60);
      const since = Date.now() - (lastSent.get(key) ?? -Infinity);
      if (since < 60_000) {
        const wait = Math.max(1, Math.ceil((60_000 - since) / 1000));
        throw new ApiError(429, "code_cooldown", `You can ask for another code in ${wait} s.`, wait);
      }
      lastSent.set(key, Date.now());
      pending = { address, wrong: 0 };
      console.info(`[mock] code ${MOCK_CODE}`);
      return { address, expiresInSeconds: 900, resendInSeconds: 60 };
    },
    async confirmEmailCode(code) {
      await latency();
      if (!/^\d{6}$/.test(code)) throw new ApiError(400, "invalid_request", "code: The code is 6 digits");
      if (!pending || code === EXPIRED_CODE) throw new ApiError(410, "code_expired", "That code expired. Send a new code.");
      if (code !== MOCK_CODE) {
        pending.wrong += 1;
        if (pending.wrong < 5) throw new ApiError(400, "code_wrong", "That code isn't right.");
        pending = null;
        throw new ApiError(410, "code_locked", "Too many wrong tries. Send a new code.");
      }
      state.email = { address: pending.address, source: "added" };
      pending = null;
      save(state);
      return me();
    },
    async sendHelp(request: HelpRequest) {
      await latency();
      const log = ((window as unknown as { mockHelp?: HelpRequest[] }).mockHelp ??= []);
      log.push(structuredClone(request));
      const before = sent.get(request.requestId);
      // The same request again is that request; its id with other words is refused, as the server does.
      if (before && before.words !== wordsOf(request)) throw new ApiError(409, "request_changed", "This request was already sent with different details.");
      if (before) return { ...before.result, created: false };
      if (changedNext) {
        changedNext = false;
        throw new ApiError(409, "request_changed", "This request was already sent with different details.");
      }
      if (helpMode === "limited") throw new ApiError(429, "help_rate_limited", "You've sent a lot of requests in the last hour. Try again in 38 min, or ask in the camelAI Discord.", 38 * 60);
      if (failNext) {
        failNext = false;
        throw new ApiError(500, "internal", "Something went wrong");
      }
      const description = request.description.trim();
      if (!description || description.length > DESCRIPTION_MAX) throw new ApiError(400, "invalid_request", "description: Too long or empty");
      if (!HELP_TOPICS.includes(request.topic) || !HELP_BLOCKING.includes(request.blocking)) throw new ApiError(400, "invalid_request", "topic: Invalid option");
      // The first in a page is the one the screenshots and tests know; the rest as the server makes them.
      const id = sent.size ? `HR-${Array.from({ length: 4 }, () => ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)]).join("")}` : "HR-7KQ2";
      const result = { id, replyEmail: me().email?.address ?? null, created: true };
      sent.set(request.requestId, { words: wordsOf(request), result });
      return result;
    },
  };
}
