import { managerBriefStateSchema, type TierLimitInfo } from "./types";
import { botConfigSchema, testSettingsSchema, configChannelsSchema, configRolesSchema, configTargetsSchema, configThreadsSchema, serverBotsSchema, serverEmojisSchema, serverMembersSchema } from "./types";
import { botPageSummarySchema, botPageViewSchema, PAGE_KIT_QUERY, pageCallResponseSchema, pageDataResultSchema, pagePictureListSchema, pagePictureSchema, viewedAs, type PagePicture, type PageScope } from "./pages";
import { waitForLanguageSave } from "@/i18n/preference-save";
import { apiAuth, apiPath, apiUnauthorized } from "./runtime";
import { creatorMeSchema, creatorCodeCheckSchema, opsCreatorsSchema } from "./types";
import { creditLedgerSchema, creditsTodaySchema, redeemedCodeSchema, rewardsSchema, referralsSchema, referralInviteSchema } from "./types";
import { botActivitySchema, botHistorySchema, botInvitationSchema, botInviteSchema, botSharingSchema, botTransferSchema, publicBotSchema, transferCheckSchema, publicBotTextSchema, publicDashboardSchema, publicLinkSchema, publicServersSchema } from "./types";
import { flushBotJourney } from "@/lib/bot-journey";
import { z } from "zod";
import { signInUrl } from "@/lib/sign-in";
import { ALL_CHANNELS } from "@/lib/binding";
import { builderChat } from "./builder-chat";
import type { Api, BuilderChat } from "./contract";
import {
  activitySchema, ApiError, autocompleteSessionSchema, notifyTierLimitError, eventPageSchema, appCheckSchema, appGuildSchema, builderBudgetSchema, builderStateSchema, camelBotSchema, discordAppSchema, tokenRequestSchema, tokenRequestAnswerSchema, secretRequestSchema, botFileSchema, botSchema, channelSchema, checkSchema, fileContentSchema, guildSchema, logSchema,
  opsActiveDaySchema, opsBlockerDaysSchema, opsBlockersSchema, opsBotCohortSchema, opsBotSchema, opsBotInsightsSchema, opsCohortSchema, opsDaySchema, opsFindingSchema, opsHealthSchema, opsHourSchema, opsMoneySchema, opsReportSchema, opsServerSchema, opsSignupSchema, opsSpendSchema, opsTestServersSchema, opsTriageProblemSchema, opsTriageSchema,
  opsUserSchema,
  templateStartSchema, templateStartedSchema, emailCodeSentSchema, helpSentSchema, ideaSchema, ideaStartedSchema, meSchema, pageSchema, previewFileSchema, builderFileSchema, dictationSchema, previewQueryResultSchema, previewRunSchema, previewRunsSchema, previewScheduleSchema, previewTablesSchema, versionSchema, botChangesSchema, botReachSchema, nextStepsSchema, serverProfileSchema, botSecretSchema, botSecretsSchema, secretAskSchema, helloSchema, helloResultSchema, previewServerSchema,
} from "./types";

const enc = encodeURIComponent;
/** A pages route's query: the build, the server when there is one, and who it is looked at as when that is not the owner. */
// Every page request says which kit this build draws (`kit=` and PAGE_KIT), so a tab from before kits can be told to reload.
const pageQuery = (scope: PageScope) => `preview=${scope.preview}${scope.guild ? `&guild=${enc(scope.guild)}` : ""}${viewedAs(scope.as) ? `&as=${viewedAs(scope.as)}` : ""}&${PAGE_KIT_QUERY}`;
/**
 * Where a bot's pages are asked for, and what goes with them: by its id, a public bot's by its code, or the Discord
 * Activity's by its session (`activity`: the bot and the server are the session's). The code's and the session's
 * routes are live only: their query is the server and the kit alone, and their bodies carry no `as`, `code` or `activity`.
 */
const pagesAt = (id: string, scope: PageScope) => (scope.activity ? "/api/pages" : scope.code ? `/api/public-bots/${enc(scope.code)}/pages` : `/api/bots/${enc(id)}/pages`);
const pagesQuery = (scope: PageScope) => (scope.code || scope.activity ? `?${scope.guild ? `guild=${enc(scope.guild)}&` : ""}${PAGE_KIT_QUERY}` : `?${pageQuery(scope)}`);
const pagesBody = <T extends PageScope>({ code, as, activity, ...rest }: T) => (code || activity ? rest : { ...rest, as: viewedAs(as) });

async function request(method: string, path: string, body?: unknown, signal?: AbortSignal, keepalive = false, cache?: RequestCache): Promise<Response> {
  // The app's cookie, or the Activity's base and bearer (runtime.ts).
  const auth = apiAuth();
  const headers: Record<string, string> = { ...auth.headers };
  if (method !== "GET") headers["X-Requested-With"] = "fetch";
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(apiPath(path), { method, headers, credentials: auth.credentials, body: body === undefined ? undefined : JSON.stringify(body), signal, keepalive, ...(cache ? { cache } : {}) });
  if (!response.ok) {
    if (response.status === 401) apiUnauthorized();
    type ResponseError = Partial<TierLimitInfo> & { code?: string; retryAfter?: number; profile?: unknown; field?: unknown };
    const value = (await response.json().catch(() => ({}))) as Partial<TierLimitInfo> & { error?: string | ResponseError };
    const error: ResponseError =
      typeof value.error === "object" && value.error !== null
        ? value.error
        : value.error === "tier_limit"
          ? { code: "tier_limit", message: value.message, resource: value.resource, tier: value.tier, requiredTier: value.requiredTier,
            limit: value.limit, current: value.current, editor: value.editor, adding: value.adding, needed: value.needed, upgradeTier: value.upgradeTier, upgradeNeeded: value.upgradeNeeded }
          : { message: value.error };
    // A 429 says when to ask again: in its body, or (from a proxy) only its Retry-After header.
    const retryAfter = typeof error?.retryAfter === "number" ? error.retryAfter : Number(response.headers.get("retry-after")) || undefined;
    // A page call's field_invalid may name the field it is about (kit 3).
    // A transfer's refusal carries its counts (src/api/bot-transfers.ts): kept on the error for the words.
    const apiError = new ApiError(response.status, error?.code ?? `http_${response.status}`, error?.message ?? "Something went wrong. Try again.", retryAfter, error?.profile, error && "field" in error ? error.field : undefined, error);
    if (apiError.tierLimit) notifyTierLimitError(apiError.tierLimit);
    throw apiError;
  }
  return response;
}

/**
 * Kit 5: a page picture's raw bytes, sent with how far along it is (`fetch` can't say), as the server's other calls
 * fail: an ApiError with the server's code and words.
 */
function uploadPicture(path: string, picture: Blob, onProgress?: (fraction: number) => void): Promise<PagePicture> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.withCredentials = true;
    xhr.setRequestHeader("X-Requested-With", "fetch");
    xhr.setRequestHeader("Content-Type", picture.type || "application/octet-stream");
    xhr.upload.onprogress = event => { if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total); };
    xhr.onerror = () => reject(new ApiError(0, "network", "The picture didn't upload. Try again."));
    xhr.onload = () => {
      let value: unknown = null;
      try { value = JSON.parse(xhr.responseText); } catch { /* not JSON: said by its status */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        const parsed = pagePictureSchema.safeParse(value);
        if (parsed.success) resolve(parsed.data);
        else reject(new ApiError(500, "bad_answer", "The picture didn't upload. Try again."));
        return;
      }
      const error = value && typeof value === "object" && "error" in value ? (value as { error?: unknown }).error : undefined;
      const said = error && typeof error === "object" ? error as { code?: unknown; message?: unknown; retryAfter?: unknown } : { message: error };
      const retryAfter = typeof said.retryAfter === "number" ? said.retryAfter : Number(xhr.getResponseHeader("retry-after")) || undefined;
      reject(new ApiError(xhr.status, typeof said.code === "string" ? said.code : `http_${xhr.status}`, typeof said.message === "string" && said.message ? said.message : "The picture didn't upload. Try again.", retryAfter));
    };
    xhr.send(picture);
  });
}
const picturesAt = (guildId: string, botId: string) => `/api/servers/${enc(guildId)}/bots/${enc(botId)}/pictures`;

async function json<T extends z.ZodType>(schema: T, method: string, path: string, body?: unknown): Promise<z.infer<T>> {
  const response = await request(method, path, body);
  return schema.parse(await response.json());
}

const bots = botSchema.array();
/** /ops/mcp's tools answer `{ rows }`. */
const rowsOf = <T extends z.ZodType>(row: T) => z.object({ rows: z.array(row) });

export const realApi: Api = {
  mode: "real",
  creatorMe: () => json(creatorMeSchema, "GET", "/api/creators/me"),
  checkCreatorCode: (code) => json(creatorCodeCheckSchema, "GET", `/api/creators/code?code=${enc(code)}`),
  applyCreator: (input) => json(creatorMeSchema, "POST", "/api/creators/apply", input),
  addCreatorVideo: (input) => json(creatorMeSchema, "POST", "/api/creators/videos", input),
  withdrawCreator: () => json(creatorMeSchema, "DELETE", "/api/creators/apply"),
  opsCreator: (user, input) => json(creatorMeSchema, "POST", `/api/ops/creators/${enc(user)}`, input),
  async paywallEvent(body) { await request("POST", "/api/me/paywall", body); },
  redeemCode: (code) => json(redeemedCodeSchema, "POST", "/api/rewards/redeem", { code }),
  rewards: () => json(rewardsSchema, "GET", "/api/rewards"),
  credits: (options = {}) => {
    const query = new URLSearchParams({ ...(options.range ? { range: options.range } : {}), ...(options.before ? { before: String(options.before) } : {}) }).toString();
    return json(creditLedgerSchema, "GET", `/api/credits${query ? `?${query}` : ""}`);
  },
  creditsToday: (fresh = false) => json(creditsTodaySchema, "GET", fresh ? "/api/credits/today?fresh=1" : "/api/credits/today"),
  referrals: () => json(referralsSchema, "GET", "/api/referrals"),
  referralInvite: (code) => json(referralInviteSchema, "GET", `/api/referrals/invite/${enc(code)}`),
  async me() {
    try {
      return await json(meSchema, "GET", "/api/me");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }
  },
  updateMe(patch) {
    return json(meSchema, "PATCH", "/api/me", patch);
  },
  async createFlowStep(step, startScreen, idea) {
    await request("POST", "/api/me/create-flow", { step, ...(startScreen ? { startScreen } : {}), ...(idea ? { idea } : {}) });
  },
  async booted(page) {
    await request("POST", "/api/me/booted", { page });
  },
  async appError(report) {
    await request("POST", "/api/app-error", report);
  },
  async communityCard(action) {
    await request("POST", "/api/me/community-card", { action });
  },
  async announcement(announcement, action) {
    const response = await request("POST", "/api/me/announcement", { announcement, action }, undefined, action !== "shown");
    if (response.status === 204) return { recorded: false };
    return z.object({ recorded: z.boolean() }).parse(await response.json());
  },
  requestEmailCode: (address) => json(emailCodeSentSchema, "POST", "/api/me/email/code", { address }),
  confirmEmailCode: (code) => json(meSchema, "POST", "/api/me/email/confirm", { code }),
  sendHelp: (request) => json(helpSentSchema, "POST", "/api/help", request),
  signIn(options) {
    void Promise.race([flushBotJourney(), new Promise(resolve => setTimeout(resolve, 800))]).finally(() => window.location.assign(signInUrl(window.location, options)));
  },
  frontDoor(event, source) {
    // keepalive: Sign in's, sent as the page leaves for Discord, is still counted.
    void fetch("/api/front-door", { method: "POST", keepalive: true, credentials: "same-origin", headers: { "X-Requested-With": "fetch", "Content-Type": "application/json" }, body: JSON.stringify({ event, source }) }).catch(() => {});
  },
  agreeToTerms: (version) => json(meSchema, "POST", "/api/me/terms", { version }),
  async signOut() {
    await request("POST", "/auth/logout");
  },
  guilds: () => json(guildSchema.array(), "GET", "/api/guilds"),
  camelBot: () => json(camelBotSchema, "GET", "/api/camel-bot"),
  channels: (guildId, botId) => json(channelSchema.array(), "GET", `/api/guilds/${enc(guildId)}/channels${botId ? `?bot=${enc(botId)}` : ""}`),

  bots: () => json(bots, "GET", "/api/bots"),
  bot: (id) => json(botSchema, "GET", `/api/bots/${enc(id)}`),
  createBot: async (input) => { await waitForLanguageSave(); return json(botSchema, "POST", "/api/bots", input); },
  sharing: id => json(botSharingSchema, "GET", `/api/bots/${enc(id)}/sharing`),
  setShared: (id, shared) => json(botSharingSchema, shared ? "PUT" : "DELETE", `/api/bots/${enc(id)}/sharing`),
  editorInviteCard: (id, card) => json(z.object({ username: z.string(), url: z.string() }), "GET", `/api/bots/${enc(id)}/editor-invite-card?card=${enc(card)}`),
  invite: (id, username) => json(botInviteSchema, "POST", `/api/bots/${enc(id)}/invites`, { username }),
  cancelInvite: (id, inviteId) => json(botSharingSchema, "DELETE", `/api/bots/${enc(id)}/invites/${enc(inviteId)}`),
  async removeCollaborator(id, user) {
    await request("DELETE", `/api/bots/${enc(id)}/collaborators/${enc(user)}`);
  },
  transferCheck: async (id, to) => (await json(transferCheckSchema, "GET", `/api/bots/${enc(id)}/transfer/check?to=${enc(to)}`)).problems,
  sendTransfer: async (id, to, confirm) => (await json(z.object({ transfer: botTransferSchema }), "POST", `/api/bots/${enc(id)}/transfer`, { to, confirm })).transfer,
  async cancelTransfer(id) {
    await request("DELETE", `/api/bots/${enc(id)}/transfer`);
  },
  acceptTransfer: async (id, transfer) => (await json(z.object({ bot: botSchema }), "POST", `/api/bots/${enc(id)}/transfer/accept`, { id: transfer })).bot,
  async declineTransfer(id, transfer) {
    await request("POST", `/api/bots/${enc(id)}/transfer/decline`, { id: transfer });
  },
  botActivity: id => json(botActivitySchema, "GET", `/api/bots/${enc(id)}/activity`),
  botHistory: (id, cursor) => json(botHistorySchema, "GET", `/api/bots/${enc(id)}/history${cursor ? `?cursor=${enc(cursor)}` : ""}`),
  invitation: token => json(botInvitationSchema, "GET", `/api/bot-invites/${enc(token)}`),
  joinBot: token => json(botSharingSchema, "POST", `/api/bot-invites/${enc(token)}/join`),
  publicLink: id => json(publicLinkSchema, "GET", `/api/bots/${enc(id)}/public-link`),
  setPublicLink: (id, on, options = {}) =>
    json(publicLinkSchema, on ? "PUT" : "DELETE", `/api/bots/${enc(id)}/public-link${!on && options.remove ? "?remove=1" : ""}`),
  newPublicLinkCode: id => json(publicLinkSchema, "POST", `/api/bots/${enc(id)}/public-link/code`),
  publicServers: (id, options = {}) => {
    const query = new URLSearchParams();
    if (options.q) query.set("q", options.q);
    if (options.cursor) query.set("cursor", options.cursor);
    const search = query.size ? `?${query}` : "";
    return json(publicServersSchema, "GET", `/api/bots/${enc(id)}/public-servers${search}`);
  },
  async removePublicServer(id, guildId) {
    await request("DELETE", `/api/bots/${enc(id)}/public-servers/${enc(guildId)}`);
  },
  publicBot: code => json(publicBotSchema, "GET", `/api/public-bots/${enc(code)}`),
  publicDashboard: code => json(publicDashboardSchema, "GET", `/api/public-bots/${enc(code)}/dashboard`),
  publicBotText: (code, kind) => json(publicBotTextSchema, "GET", `/api/public-bots/${enc(code)}/${kind}`),
  setPublicText: (id, kind, text) => json(publicLinkSchema, text === null ? "DELETE" : "PUT", `/api/bots/${enc(id)}/public-texts/${kind}`, text === null ? undefined : { text }),
  async reportPublicBot(code, report) {
    await request("POST", `/api/public-bots/${enc(code)}/report`, report);
  },
  webhooks: id => json(z.array(z.object({ name: z.string(), url: z.string() })), "GET", `/api/bots/${enc(id)}/webhooks`),
  rotateWebhook: (id, name) => json(z.object({ name: z.string(), url: z.string() }), "POST", `/api/bots/${enc(id)}/webhooks/${enc(name)}/rotate`),
  updateBot: (id, patch) => json(botSchema, "PATCH", `/api/bots/${enc(id)}`, patch),
  setSafetyLimits: (id, limits) => json(botSchema, "PUT", `/api/bots/${enc(id)}/safety-limits`, limits),
  async deleteBot(id) {
    await request("DELETE", `/api/bots/${enc(id)}`);
  },
  templateStart: (id) => json(templateStartSchema, "GET", `/api/template-starts/${enc(id)}`),
  startTemplate: async (id, input) => { await waitForLanguageSave(); return json(templateStartedSchema, "POST", `/api/template-starts/${enc(id)}/start`, input); },
  idea: (id) => json(ideaSchema, "GET", `/api/ideas/${enc(id)}`),
  startIdea: async (id, input) => { await waitForLanguageSave(); return json(ideaStartedSchema, "POST", `/api/ideas/${enc(id)}/start`, input); },

  files: (id) => json(botFileSchema.array(), "GET", `/api/bots/${enc(id)}/files`),
  async file(id, path) {
    return (await json(fileContentSchema, "GET", `/api/bots/${enc(id)}/files/${path.split("/").map(enc).join("/")}`)).content;
  },
  check: (id) => json(checkSchema, "POST", `/api/bots/${enc(id)}/check`, {}),

  preview: (id, body) => json(previewRunSchema, "POST", `/api/bots/${enc(id)}/preview`, body),
  async previewVoice(id, voice, text) {
    return (await request("POST", `/api/bots/${enc(id)}/voice/preview`, { voice, ...(text ? { text } : {}) })).blob();
  },
  async previewRuns(id, after, options = {}) {
    const response = await request("GET", `/api/bots/${enc(id)}/preview?after=${after}${options.wait ? "&wait=1" : ""}`, undefined, options.signal);
    return previewRunsSchema.parse(await response.json());
  },
  async uploadPreviewFile(id, file, options) {
    const response = await fetch(`/api/bots/${enc(id)}/preview/files`, {
      method: "POST", credentials: "same-origin", body: file,
      headers: {
        "X-Requested-With": "fetch", "Content-Type": file.type || "application/octet-stream", "X-File-Name": encodeURIComponent(options.name),
        ...(options.voiceSeconds !== undefined ? { "X-Voice-Seconds": String(options.voiceSeconds) } : {}),
      },
    });
    if (!response.ok) {
      const value = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      throw new ApiError(response.status, value.error?.code ?? `http_${response.status}`, value.error?.message ?? (response.status === 413 ? "That file is too large: 20 MB at most, as on Discord." : "The file didn't upload. Try again."));
    }
    return previewFileSchema.parse(await response.json());
  },
  async uploadBuilderFile(file, options) {
    const response = await fetch("/api/builder/files", {
      method: "POST", credentials: "same-origin", body: file,
      headers: { "X-Requested-With": "fetch", "Content-Type": file.type || "application/octet-stream", "X-File-Name": encodeURIComponent(options.name) },
    });
    if (!response.ok) {
      const value = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      throw new ApiError(response.status, value.error?.code ?? `http_${response.status}`, value.error?.message ?? (response.status === 413 ? "That file is too large: 20 MB at most, as on Discord." : "The file didn't upload. Try again."));
    }
    return builderFileSchema.parse(await response.json());
  },
  async autocompleteSession() {
    const response = await request("POST", "/api/autocomplete-session", undefined, undefined, false, "no-store");
    return autocompleteSessionSchema.parse(await response.json());
  },
  async dictate(audio, { signal }) {
    const response = await fetch("/api/dictation", {
      method: "POST", credentials: "same-origin", body: audio, signal,
      headers: { "X-Requested-With": "fetch", "Content-Type": audio.type },
    });
    if (!response.ok) {
      const value = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      throw new ApiError(response.status, value.error?.code ?? `http_${response.status}`, value.error?.message ?? "The recording couldn't be written down.");
    }
    return dictationSchema.parse(await response.json());
  },
  previewData: (id) => json(previewTablesSchema, "GET", `/api/bots/${enc(id)}/preview/data`),
  queryPreviewData: (id, sql) => json(previewQueryResultSchema, "POST", `/api/bots/${enc(id)}/preview/data`, { sql }),
  previewSchedules: (id) => json(previewScheduleSchema.array(), "GET", `/api/bots/${enc(id)}/preview/schedules`),
  previewServer: (id) => json(previewServerSchema, "GET", `/api/bots/${enc(id)}/preview/server`),
  setPreviewServer: (id, guild) => json(previewServerSchema, "PUT", `/api/bots/${enc(id)}/preview/server`, { guild }),
  async previewServerEvent(id, kind) { await request("POST", `/api/bots/${enc(id)}/preview/server/events`, { kind }); },
  async resetPreview(id) {
    await request("DELETE", `/api/bots/${enc(id)}/preview`);
  },

  versions: (id) => json(versionSchema.array(), "GET", `/api/bots/${enc(id)}/versions`),
  changes: (id) => json(botChangesSchema, "GET", `/api/bots/${enc(id)}/changes`),
  reach: (id) => json(botReachSchema, "GET", `/api/bots/${enc(id)}/reach`),
  nextSteps: (id) => json(nextStepsSchema, "GET", `/api/bots/${enc(id)}/next-steps`),
  hello: async (id) => (await json(helloSchema, "GET", `/api/bots/${enc(id)}/hello`)).offer,
  helloAction: async (id, action) => (await json(helloResultSchema, "POST", `/api/bots/${enc(id)}/hello`, { action })).url,
  release: (id, version, label) => json(versionSchema, "POST", `/api/bots/${enc(id)}/release`, { ...(version === undefined ? {} : { version }), ...(label === undefined ? {} : { label }) }),
  labelVersion: (id, version, label) => json(versionSchema, "PATCH", `/api/bots/${enc(id)}/versions/${version}`, { label }),
  rollback: (id, version) => json(versionSchema, "POST", `/api/bots/${enc(id)}/versions/${version}/rollback`),
  versionFiles: (id, version) => json(botFileSchema.array(), "GET", `/api/bots/${enc(id)}/versions/${version}/files`),
  async versionFile(id, version, path) {
    return (await json(fileContentSchema, "GET", `/api/bots/${enc(id)}/versions/${version}/files/${path.split("/").map(enc).join("/")}`)).content;
  },
  versionDownloadUrl: (id, version) => `/api/bots/${enc(id)}/versions/${version}/download`,

  async installUrl(id, guildId, testSettings) {
    // The test settings to copy once the install has published it: sent only when some were chosen.
    const query = new URLSearchParams({ ...(guildId ? { guildId } : {}), ...(testSettings?.length ? { testSettings: testSettings.join(",") } : {}) }).toString();
    const response = await request("GET", `/api/bots/${enc(id)}/install${query ? `?${query}` : ""}`);
    return ((await response.json()) as { url: string }).url;
  },
  bind: (id, guildId, channelId) => json(botSchema, "POST", `/api/bots/${enc(id)}/bindings`, channelId === ALL_CHANNELS ? { guildId, allChannels: true } : { guildId, channelId }),
  async unbind(id, guildId, channelId) {
    await request("DELETE", `/api/bots/${enc(id)}/bindings/${enc(guildId)}/${enc(channelId)}`);
  },

  events: (id, cursor, options) => {
    const query = new URLSearchParams({ ...(cursor ? { cursor } : {}), ...(options?.hideIgnored ? { ignored: "hide" } : {}) }).toString();
    return json(eventPageSchema, "GET", `/api/bots/${enc(id)}/events${query ? `?${query}` : ""}`);
  },
  logs: (id, cursor) => json(pageSchema(logSchema), "GET", `/api/bots/${enc(id)}/logs${cursor ? `?cursor=${enc(cursor)}` : ""}`),
  live(id, onMessage) {
    // The server ends the stream after a while; EventSource reconnects by itself.
    const source = new EventSource(`/api/bots/${enc(id)}/live`);
    const read = <T>(schema: z.ZodType<T>, data: string): T | null => {
      try {
        return schema.parse(JSON.parse(data));
      } catch {
        return null;
      }
    };
    source.addEventListener("event", (frame) => {
      const event = read(activitySchema, frame.data);
      if (event) onMessage({ type: "event", event });
    });
    source.addEventListener("log", (frame) => {
      const log = read(logSchema, frame.data);
      if (log) onMessage({ type: "log", log });
    });
    return () => source.close();
  },
  exportUrl: (id) => `/api/bots/${enc(id)}/export`,

  async builder(): Promise<BuilderChat> {
    // The person's camel-builder chat: the chat client mints its own short-lived browser tokens through the route (with
    // our session cookie), and streams from camelRun directly.
    return builderChat({ endpoint: "/api/builder/chat", headers: { "X-Requested-With": "fetch" } });
  },
  builderState: () => json(builderStateSchema, "GET", "/api/builder"),
  builderBudget: () => json(builderBudgetSchema, "GET", "/api/builder/budget"),
  tokenRequest: (id) => json(tokenRequestSchema, "GET", `/api/builder/token-requests/${enc(id)}`),
  secretRequest: (id) => json(secretRequestSchema, "GET", `/api/builder/secret-requests/${enc(id)}`),
  submitSecretRequest: (id, secret) => json(tokenRequestAnswerSchema, "POST", `/api/builder/secret-requests/${enc(id)}`, { secret }),
  managerBrief: (briefId) => json(managerBriefStateSchema, "GET", `/api/builder/briefs/${enc(briefId)}`),
  async stopManagerBrief(briefId) {
    await request("POST", `/api/builder/briefs/${enc(briefId)}/stop`);
  },
  submitTokenRequest: (id, token) => json(tokenRequestAnswerSchema, "POST", `/api/builder/token-requests/${enc(id)}`, { token }),

  apps: () => json(discordAppSchema.array(), "GET", "/api/apps"),
  app: (appId) => json(discordAppSchema, "GET", `/api/apps/${enc(appId)}`),
  checkAppToken: (token) => json(appCheckSchema, "POST", "/api/apps/check", { token }),
  connectApp: (token) => json(discordAppSchema, "POST", "/api/apps", { token }),
  replaceAppToken: (appId, token) => json(discordAppSchema, "PUT", `/api/apps/${enc(appId)}/token`, { token }),
  updateApp: (appId, patch) => json(discordAppSchema, "PATCH", `/api/apps/${enc(appId)}`, patch),
  refreshApp: (appId) => json(discordAppSchema, "POST", `/api/apps/${enc(appId)}/refresh`, {}),
  enableMessageContent: (appId) => json(discordAppSchema, "POST", `/api/apps/${enc(appId)}/message-content`, {}),
  enableServerMembers: (appId) => json(discordAppSchema, "POST", `/api/apps/${enc(appId)}/server-members`, {}),
  setAppClientSecret: (appId, secret) =>
    secret === null ? json(discordAppSchema, "DELETE", `/api/apps/${enc(appId)}/client-secret`) : json(discordAppSchema, "PUT", `/api/apps/${enc(appId)}/client-secret`, { secret }),
  appGuilds: (appId) => json(appGuildSchema.array(), "GET", `/api/apps/${enc(appId)}/guilds`),
  async appInstallUrl(app, guildId) {
    const url = new URL(app.installUrl);
    if (guildId) {
      url.searchParams.set("guild_id", guildId);
      url.searchParams.set("disable_guild_select", "true");
    }
    return url.toString();
  },
  async disconnectApp(appId) {
    await request("DELETE", `/api/apps/${enc(appId)}`);
  },
  serverProfile: (id) => json(serverProfileSchema, "GET", `/api/bots/${enc(id)}/profile`),
  botConfig: (id, preview = false, guild) => json(botConfigSchema, "GET", `/api/bots/${enc(id)}/config?preview=${preview}${guild ? `&guild=${enc(guild)}` : ""}`),
  botPages: (id, scope) => json(botPageSummarySchema.array(), "GET", `${pagesAt(id, scope)}${pagesQuery(scope)}`),
  botPage: (id, page, scope) => json(botPageViewSchema, "GET", `${pagesAt(id, scope)}/${enc(page)}${pagesQuery(scope)}`),
  botPageData: (id, request) => json(pageDataResultSchema.array(), "POST", `${pagesAt(id, request)}/data?${PAGE_KIT_QUERY}`, pagesBody(request)),
  botPageCall: (id, request) => json(pageCallResponseSchema, "POST", `${pagesAt(id, request)}/call?${PAGE_KIT_QUERY}`, pagesBody(request)),
  serverBots: (guildId) => json(serverBotsSchema, "GET", `/api/servers/${enc(guildId)}/bots`),
  serverBotSettings: (guildId, botId) => json(botConfigSchema, "GET", `/api/servers/${enc(guildId)}/bots/${enc(botId)}/settings`),
  setServerBotSettings: (guildId, botId, patch) => json(botConfigSchema, "PATCH", `/api/servers/${enc(guildId)}/bots/${enc(botId)}/settings`, patch),
  serverBotChannels: async (guildId, botId) => (await json(configChannelsSchema, "GET", `/api/servers/${enc(guildId)}/bots/${enc(botId)}/channels`)).channels,
  serverBotThreads: async (guildId, botId) => (await json(configThreadsSchema, "GET", `/api/servers/${enc(guildId)}/bots/${enc(botId)}/threads`)).threads,
  serverBotRoles: async (guildId, botId) => (await json(configRolesSchema, "GET", `/api/servers/${enc(guildId)}/bots/${enc(botId)}/roles`)).roles,
  previewConfigTargets: (botId) => json(configTargetsSchema, "GET", `/api/bots/${enc(botId)}/config/preview-targets`),
  serverBotMembers: async (guildId, botId, q) => (await json(serverMembersSchema, "GET", `/api/servers/${enc(guildId)}/bots/${enc(botId)}/members?q=${enc(q)}`)).members,
  serverBotEmojis: async (guildId, botId) => (await json(serverEmojisSchema, "GET", `/api/servers/${enc(guildId)}/bots/${enc(botId)}/emojis`)).emojis,
  serverBotPictures: (guildId, botId, preview) => json(pagePictureListSchema, "GET", `${picturesAt(guildId, botId)}?preview=${preview}`),
  uploadServerBotPicture: (guildId, botId, picture, { preview, onProgress }) => uploadPicture(`${picturesAt(guildId, botId)}?preview=${preview}`, picture, onProgress),
  async removeServerBotPicture(guildId, botId, id, preview) {
    await request("DELETE", `${picturesAt(guildId, botId)}/${enc(id)}?preview=${preview}`);
  },
  setBotConfig: (id, patch, preview = false, guild) => json(botConfigSchema, "PATCH", `/api/bots/${enc(id)}/config?preview=${preview}${guild ? `&guild=${enc(guild)}` : ""}`, patch),
  testSettings: async (id) => (await json(testSettingsSchema, "GET", `/api/bots/${enc(id)}/config/test-settings`)).settings,
  copyTestSettings: (id, settings) => json(botConfigSchema, "POST", `/api/bots/${enc(id)}/config/test-settings`, { settings }),
  botSecrets: (id) => json(botSecretsSchema, "GET", `/api/bots/${enc(id)}/secrets`),
  botSecretAsk: (id, name) => json(secretAskSchema, "GET", `/api/bots/${enc(id)}/secrets/${enc(name)}/ask`),
  setBotSecret: (id, name, value, hosts, inBody) => json(botSecretSchema, "PUT", `/api/bots/${enc(id)}/secrets/${enc(name)}`, { value, hosts, inBody }),
  async removeBotSecret(id, name) {
    await request("DELETE", `/api/bots/${enc(id)}/secrets/${enc(name)}`);
  },
  saveServerProfile: (id, patch) =>
    patch === null ? json(serverProfileSchema, "DELETE", `/api/bots/${enc(id)}/profile`) : json(serverProfileSchema, "PUT", `/api/bots/${enc(id)}/profile`, patch),
  setBotApp: (botId, appId) => json(botSchema, "PUT", `/api/bots/${enc(botId)}/app`, { appId }),
  setMadeWith: (id, shown, expect) => json(botSchema, "PUT", `/api/bots/${enc(id)}/made-with`, { shown, ...(expect === undefined ? {} : { expect }) }),

  ops: {
    creators: () => json(opsCreatorsSchema, "GET", "/api/ops/creators"),
    users: async () => (await json(rowsOf(opsUserSchema), "GET", "/api/ops/users")).rows,
    bots: async () => (await json(rowsOf(opsBotSchema), "GET", "/api/ops/bots")).rows,
    signupsDaily: async (days) => (await json(rowsOf(opsSignupSchema), "GET", `/api/ops/signups_daily?days=${days}`)).rows,
    eventsHourly: async (range) =>
      (await json(rowsOf(opsHourSchema), "GET", `/api/ops/events_hourly?${range.by === "day" ? `by=day&days=${range.days}` : `by=hour&hours=${range.hours}`}`)).rows,
    findings: async (days) => (await json(rowsOf(opsFindingSchema), "GET", `/api/ops/findings?days=${days}`)).rows,
    health: () => json(opsHealthSchema, "GET", "/api/ops/health"),
    daily: async (days) => (await json(rowsOf(opsDaySchema), "GET", `/api/ops/daily?days=${days}`)).rows,
    servers: async () => (await json(rowsOf(opsServerSchema), "GET", "/api/ops/servers")).rows,
    botInsights: (filter = {}) => {
      const query = new URLSearchParams(Object.entries(filter).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
      return json(opsBotInsightsSchema, "GET", `/api/ops/bot_insights${query.size ? `?${query}` : ""}`);
    },
    testServers: (days) => json(opsTestServersSchema, "GET", `/api/ops/test_servers?days=${days}`),
    cohorts: async (weeks) => (await json(rowsOf(opsCohortSchema), "GET", `/api/ops/cohorts?weeks=${weeks}`)).rows,
    actives: async (days) => (await json(rowsOf(opsActiveDaySchema), "GET", `/api/ops/actives?days=${days}`)).rows,
    botCohorts: async (weeks) => (await json(rowsOf(opsBotCohortSchema), "GET", `/api/ops/bot_cohorts?weeks=${weeks}`)).rows,
    spend: (days, team) => json(opsSpendSchema, "GET", `/api/ops/spend?days=${days}${team ? "&team=true" : ""}`),
    money: (days) => json(opsMoneySchema, "GET", `/api/ops/money?days=${days}`),
    reports: async (days) => (await json(rowsOf(opsReportSchema), "GET", `/api/ops/reports?days=${days}`)).rows,
    blockers: (days) => json(opsBlockersSchema, "GET", `/api/ops/blockers?days=${days}`),
    blockerDays: async (days) => (await json(opsBlockerDaysSchema, "GET", `/api/ops/blockers?days=${days}&parts=days`)).days,
    triage: () => json(opsTriageSchema, "GET", "/api/ops/triage"),
    triageProblem: (key) => json(opsTriageProblemSchema, "GET", `/api/ops/triage_problem?key=${enc(key)}`),
  },
};
