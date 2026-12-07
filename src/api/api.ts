import { isFounder } from "../app/founders.ts";
import type { TierGates } from "../app/tier-gates.ts";
import { capabilityPhrases, declaredCapabilities, grantedCapabilities } from "../discord/public-consent.ts";
import { PageGuard, PageRoutes, PageCallInput, PageDataInput, PublicPageCallInput, PublicPageDataInput, PageSummary, PageView, PageDataResult, PageCallResult, createPageGuardState, pageKit, pageScope, publicPageScope, refusePublicPreview, type PageGuardState } from "./page-routes.ts";
import { Activities, ActivityBots, ActivityChooseInput, ActivityChosen, ActivityPages, ActivityPageView, ActivitySession, ActivitySessionInput, activityGuild, checkActivityGuild, createActivitiesState, type ActivitiesState, type ActivityConfig } from "./activity.ts";
import { pageImage } from "./page-image.ts";
import { creatorAction, type Creators } from "../app/creators.ts";
import { CREATORS } from "../shared/creators.ts";
import { CREATOR_ANNOUNCEMENT } from "../shared/announcements.ts";
import { limitHit } from "../ops/limit-hits.ts";
import type { Rewards } from "../app/rewards.ts";
import { REWARDS } from "../shared/rewards.ts";
import type { Referrals } from "../app/referrals.ts";
import { z } from "zod";
import { ALL_CHANNELS, AppError, DiscordHeldError, InstallExchangeError, MAX_APPS_PER_OWNER, PICTURE_PATH, ProfileError, completeInstall, deleteInstallWebhook, installUrl, readInstallRedirect, type DiscordApps, type PgBotDirectory } from "../discord/index.ts";
import { appView, checkView } from "./apps.ts";
import { changesVia } from "./bot-changes.ts";
import { PublicLinks, LINK_OFF, publicTextTooLong } from "./public-links.ts";
import { publicTextTitle, type PublicTextKind } from "../shared/bot-legal.ts";
import { appInstallUrl } from "../discord/apps.ts";
import { sharedAppPermissions } from "../discord/server-profiles.ts";
import { botPermissions, grantUrl } from "../discord/install.ts";
import { addLinkPreview, publicLinkPreview, installPage, isDiscordPreview, type InstallPage } from "./install-page.ts";
import type { RobloxLinkClaim, RobloxLinkPages } from "./roblox-link.ts";
import { AuthorizationError, type AuthorizeClaim, type BotAuthorizations } from "../discord/authorizations.ts";
import { avatarUrl } from "../discord/api.ts";
import type { AuthorizedEvent } from "../types.ts";
import { voiceChecklist } from "../shared/next-steps.ts";
import { migrateSessionCookie, SigninError, type Auth, type Session, type SignedIn, type SigninStart, type SigninTo } from "./auth.ts";
import { FINISH_SIGNIN_PATH, finishSigninPage } from "./finish-signin.ts";
import { browserOf } from "../ops/browser.ts";
import type { Bots } from "./bots.ts";
import { cleanIdea, cleanRef, type Ideas } from "./ideas.ts";
import type { TemplateStarts } from "./template-starts.ts";
import { TEMPLATE_STARTS } from "../shared/template-starts.ts";
import { startLang, startPath } from "../shared/create-flow-steps.ts";
import { CHAT_PATH, PICTURE_LIMITS, type Builder } from "./builder.ts";
import { BUILDER_V2_MANAGER_TOOLS_PATH, BUILDER_V2_TOOLS_PATH } from "../app/builder-v2.ts";
import type { ContactEmails } from "./contact-email.ts";
import type { FrontDoorCounts } from "./front-door.ts";
import { TEST_SERVER_EVENTS_PER_MINUTE, type TestServerCounter } from "../app/test-server-counts.ts";
import { registerBillingRoutes } from "./billing.ts";
import { ClientLimit, clientNetwork, createClientLimitState, type ClientLimitState } from "./client-limit.ts";
import { AUTOCOMPLETE_SESSIONS_PER_MINUTE, createAutocompleteBrowserSession, type AutocompleteConfig } from "./autocomplete.ts";
import { routeOf } from "../ops/events.ts";
import { PublicApiLimits, TELEMETRY_BODY_BYTES, type PublicRequestLimiter } from "./public-limits.ts";
import type { Help } from "./help.ts";
import { ApiError, badRequest, body, bodyLimited, errorResponse, json, matcher, notFound, readBodyBytes, type Params, type Route } from "./http.ts";
import { PREVIEW_FILE_LIMITS } from "../app/preview-files.ts";
import { DICTATION_LIMITS } from "../shared/dictation.ts";
import { PREVIEW_WAIT_MS } from "../app/preview-runs.ts";
import { ConfigKeySchema } from "../runtime/config-schema.ts";
import { selectedTestSettings, testSettingsHash } from "../app/bot-config.ts";
import type { CopyChoice, CopySource, ServerCopies } from "../app/server-copy.ts";
import { TIER_LIMITS, tierLimits, type PlanTier } from "../shared/tiers.ts";
import { storeUrl, type PaidCredits } from "../app/credit-skus.ts";
import type { CreditLedger } from "../app/credit-ledger.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { connectionLost, retrying, type Db } from "../db.ts";
import { createMcp } from "./mcp.ts";
import { clientIp, type OAuth } from "./oauth.ts";
import { opsTools, type OpsToolsOptions } from "../ops/mcp.ts";
import { READ_TOKEN_EXCLUDED, type OpsReadTokens } from "../ops/read-tokens.ts";
import { OPENAI_APPS_CHALLENGE } from "./apps-challenge.ts";
import { managesGuild } from "./signup-context.ts";
import type { GuildAccess } from "./guild-access.ts";
import { logPictureRefusal, type PagePictures, type PictureScope } from "./page-pictures.ts";
import { readPictureUpload } from "./picture-upload.ts";
import { TERMS_VERSION } from "../shared/legal.ts";
import * as S from "./schemas.ts";
import { TIPS_STOP_PATH, helloChannelOf, tipsUserOf, type FirstUsers } from "./first-users.ts";

const ConfigEmoji = z.object({ id: S.ConfigRole.shape.id, name: z.string(), animated: z.boolean() }).meta({ id: "ConfigEmoji" });
const ConfigEmojis = z.object({ emojis: z.array(ConfigEmoji) }).meta({ id: "ConfigEmojis" });
const PreviewConfigTargets = S.ConfigTargets.extend({ emojis: z.array(ConfigEmoji) }).meta({ id: "PreviewConfigTargets" });

// The Activity supplies its own guild. A browser may repeat it.
const ActivityPageDataInput = PublicPageDataInput.partial({ guild: true }).meta({ id: "ActivityPageDataInput" });
const ActivityPageCallInput = PublicPageCallInput.partial({ guild: true }).meta({ id: "ActivityPageCallInput" });

export interface ApiConfig {
  stripePurchases?: import("../app/stripe-purchases.ts").StripePurchases;
  /** The clock the per-minute client limits read (default Date.now): a test pins it, so a minute never rolls mid-test. */
  now?: () => number;
  /** Workers use durable counters shared across requests and colos. Node defaults to process-local limits. */
  publicRequestLimiter?: PublicRequestLimiter;
  publicLinks?: PublicLinks;
  journey?: import("../journey/journey.ts").BotJourney;
  auth: Auth;
  bots: Bots;
  ideas: Ideas;
  templateStarts?: TemplateStarts;
  /** Absent when camelRun is not configured: the builder's routes answer 503. */
  builder?: Builder;
  /** The web app's dictation (CamelRunAi.dictate): absent when camelRun is not configured, its route answers 503. */
  dictate?: (audio: Uint8Array, signal: AbortSignal) => Promise<{ text: string; seconds: number }>;
  /** HyperWrite Autocomplete browser-session broker (src/api/autocomplete.ts): absent when unconfigured, its route answers 200 { enabled: false }. */
  autocomplete?: AutocompleteConfig;
  /** A bot's hello at its go-live (src/api/first-users.ts): absent, none is offered, and its routes answer 503. */
  firstUsers?: FirstUsers;
  directory: PgBotDirectory;
  /** Bring-your-own Discord apps; absent when they are off (their routes answer 503). */
  apps?: DiscordApps;
  /**
   * People's authorizations of bots' own apps (src/discord/authorizations.ts): Discord's screen comes back to the install
   * callback with an authorize link's state, and `dispatch` runs the bot's `authorized` handler (through the inbox).
   */
  authorizations?: { store: Pick<BotAuthorizations, "complete">; dispatch(event: AuthorizedEvent, key: string): Promise<unknown> };
  publicUrl: string;
  /** Other URLs the web app answers at directly (e.g. https://bots-next.camelai.com): admitted by API CSRF Origin checks. */
  publicAliases?: string[];
  discord: { clientId: string; clientSecret: string; apiBase?: string };
  /** camel's Roblox link page (src/api/roblox-link.ts): its Discord step comes back to the sign-in callback. */
  robloxLink?: Pick<RobloxLinkPages, "claimOf" | "discordBack">;
  /**
   * The MCP endpoint (/mcp, src/api/mcp.ts) and its OAuth server (src/api/oauth.ts), with camelRun's REST calls for
   * camel-builder's turns. Absent: neither is served.
   */
  mcp?: { db: Db; oauth: OAuth; camelRun: CamelRun; turnWaitMs?: number };
  /**
   * The team's dashboard (GET /api/ops/:tool, the /ops page): /ops/mcp's tools (src/ops/mcp.ts) for a signed-in member
   * of `team` (OPS_MCP_USERS), or a request bearing one of `readTokens` (OPS_READ_TOKEN, src/ops/read-tokens.ts), which
   * opens those routes and nothing else. Absent: those routes answer 404.
   */
  ops?: { db: Db; team: string[]; readTokens?: OpsReadTokens | null; triage?: OpsToolsOptions["triage"]; referrals?: OpsToolsOptions["referrals"]; rewards?: OpsToolsOptions["rewards"]; runtime?: OpsToolsOptions["runtime"] };
  /** Get help (src/api/help.ts): absent, POST /api/help answers 503. */
  help?: Help;
  /** Emails people add themselves, confirmed by code (src/api/contact-email.ts): absent, their routes answer 503. */
  emails?: ContactEmails;
  /** The front door's counts (src/api/front-door.ts): absent, POST /api/front-door counts nothing. */
  frontDoor?: FrontDoorCounts;
  /**
   * Paid credits (docs/paid-credits.md), there only when CREDIT_SKUS is set: /api/me says the person's credits, plan and
   * the store's link (the account menu), and the MCP app says where credits are bought. Absent, /api/me has no credits.
   */
  paidCredits?: PaidCredits;
  tierGates?: TierGates;
  /** The Credits page (GET /api/credits, src/app/credit-ledger.ts): absent, 503 credits_unavailable. */
  creditLedger?: CreditLedger;
  referrals?: Referrals;
  rewards?: Rewards;
  /** Test channels that copy a real server (docs/test-server-copy.md): absent, /api/bots/:id/preview/server answers 503. */
  serverCopies?: ServerCopies;
  /** Test channels' counts (src/app/test-server-counts.ts): the web picker's picks and events. Absent, nothing is counted. */
  testServers?: TestServerCounter;
  creators?: Creators;
  /** Server settings and page viewers (src/api/guild-access.ts): absent, those routes answer 503. */
  guildAccess?: GuildAccess;
  /** Discord Activities. Without this, /activity/api answers 503. */
  activity?: ActivityConfig;
  /** Whether Camel's shared app has Activities on, as known now: it never waits on Discord. */
  sharedActivity?: () => boolean;
  pagesEnabled?: boolean;
  pageImageHost?: string;
  pagePictures?: PagePictures;
  /** Optional isolate-persistent pure-data state for per-minute client limits, page guards, live stream caps, and Activities caches/holds. */
  state?: ApiState;
  /** Optional overrides for `/api/bots/:id/live` polling, access re-check interval, max lifetime, and concurrent stream cap. */
  live?: { pollMs?: number; maxMs?: number; accessCheckMs?: number; maxPerUser?: number };
}

/**
 * Pure-data rate-limit and cache state shared across per-request `createApi()` invocations inside one Worker isolate.
 * Holds only plain values, lazily keyed Buffers, and bounded Maps — NEVER Promises, timers, or I/O.
 */
export interface ApiState {
  readonly referralLookups: ClientLimitState;
  readonly creatorApplications: ClientLimitState;
  readonly creatorCodeChecks: ClientLimitState;
  readonly testServerEvents: ClientLimitState;
  readonly creatorVideos: ClientLimitState;
  readonly rewardRedemptions: ClientLimitState;
  readonly appErrors: ClientLimitState;
  readonly reportLimit: ClientLimitState;
  readonly dictations: ClientLimitState;
  readonly autocompleteSessions: ClientLimitState;
  readonly imageGuard: PageGuardState;
  readonly pageGuard: PageGuardState;
  readonly activities: ActivitiesState;
  readonly liveStreams: Map<string, Array<{ token: symbol; expiresAt: number }>>;
}

export function createApiState(): ApiState {
  return {
    referralLookups: createClientLimitState(),
    creatorApplications: createClientLimitState(),
    creatorCodeChecks: createClientLimitState(),
    testServerEvents: createClientLimitState(),
    creatorVideos: createClientLimitState(),
    rewardRedemptions: createClientLimitState(),
    appErrors: createClientLimitState(),
    reportLimit: createClientLimitState(),
    dictations: createClientLimitState(),
    autocompleteSessions: createClientLimitState(),
    imageGuard: createPageGuardState(),
    pageGuard: createPageGuardState(),
    activities: createActivitiesState(),
    liveStreams: new Map(),
  };
}

/** How long /api/me waits for a person's wallet (camelRun's balance) before answering without it. */
export const WALLET_WAIT_MS = 1_500;

/** A version number in a path. */
const versionOf = (params: Params) => {
  if (!/^[1-9]\d{0,8}$/.test(params.version)) throw notFound(`No version ${params.version}`);
  return Number(params.version);
};
const INSTALL_MS = 30 * 60_000;
/**
 * Where an install link was made, kept in its state: `web`, the web app's Add to Discord; `mcp`, the MCP server (the
 * ChatGPT app's card and get_install_link); `chat`, camel-builder's request_install (its card in the web chat or a
 * DM); `link`, /bots/:id/add without a request (a DM's or a page's button). Its callback logs it, and an install from
 * `mcp` picks its channel on the callback's own page, whoever is signed in (the person goes back to ChatGPT after).
 */
type InstallVia = "web" | "mcp" | "chat" | "link";
/** The chosen keys and their digest. A link made before digests has only t, so its copy will be refused. */
type InstallSelection = { t?: string[]; th?: string };
const installSettingsQuery = (testSettings: InstallPage["testSettings"]) => testSettings === undefined ? "" : `&testSettings=${testSettings}`;
const installBindFailed = "Something went wrong adding it to that channel. Try again, or pick the channel in camel bots.";
/** The callback's channel picker (installPickPage): GET shows it, POST adds the bot to the channel picked. */
const INSTALL_PICK_PATH = "/auth/install/channel";
const LIVE_POLL_MS = 1_000;
const LIVE_MAX_MS = 10 * 60_000;
const LIVE_ACCESS_CHECK_MS = 30_000;
const LIVE_MAX_PER_USER = 5;
/** When to ask again after a 503 because the database could not be reached. */
const DATABASE_RETRY_AFTER_S = 5;

type Context = { session: Session | null };
type Handler = (request: Request, params: Params, context: Context) => Promise<Response>;

/**
 * The web app's server side: sign-in, the user's guilds, their bots and everything about them, and
 * the builder. JSON under /api, errors as `{ error: { code, message } }`; openapi.json describes it (scripts/openapi.ts).
 * Bot management routes answer only the owner (otherwise 404); page routes also admit authorized server viewers. Mutations need an
 * `X-Requested-With` header, and an `Origin`, when sent, of the app's own (CSRF).
 */
export function createApi(config: ApiConfig): (request: Request) => Promise<Response | null> {
  const { auth, bots, ideas, directory } = config;
  const origin = new URL(config.publicUrl).origin;
  const origins = new Set([origin, ...(config.publicAliases ?? []).map(alias => new URL(alias).origin)]);
  const installRedirect = new URL("/auth/install/callback", config.publicUrl).toString();

  const signedIn = (context: Context): Session => {
    if (!context.session) throw new ApiError(401, "unauthenticated", "Sign in first");
    return context.session;
  };
  /** The signed-in person's bot: theirs alone (owner_only for a shared bot's collaborator, src/api/sharing.ts). */
  const owned = async (context: Context, params: Params) => {
    const session = signedIn(context);
    await bots.owned(session.user.id, params.id);
    return { session, bot: params.id };
  };
  /** A bot the signed-in person works on: theirs, or a shared bot they collaborate on. */
  const worked = async (context: Context, params: Params) => {
    const session = signedIn(context);
    await bots.worked(session.user.id, params.id);
    return { session, bot: params.id };
  };
  const builder = () => {
    if (!config.builder) throw new ApiError(503, "builder_unavailable", "The builder is not configured on this server");
    return config.builder;
  };

  /** The guilds the user manages (owner, Administrator or Manage Server: `managesGuild`), as Discord says now. */
  const managed = async (session: Session) => {
    if (config.guildAccess) return config.guildAccess.managedGuilds(session, { requireDiscord: true });
    const guilds = await auth.discord<Array<{ id: string; name: string; icon: string | null; owner?: boolean; permissions?: string }>>(await auth.accessToken(session), "/users/@me/guilds", { actor: session.user.id });
    return guilds.filter(managesGuild);
  };
  const managedGuild = async (session: Session, guild: string) => {
    if (!(await managed(session)).some(entry => entry.id === guild)) throw new ApiError(403, "not_a_manager", "You need Manage Server or Administrator in that server");
  };

  const ok = (schema: z.ZodType, value: unknown, status = 200) => json(schema.parse(value), status);
  const serverCopies = () => {
    if (!config.serverCopies) throw new ApiError(503, "server_copies_unavailable", "Test channels that copy a server are not configured on this server");
    return config.serverCopies;
  };
  /** GET /api/bots/:id/preview/server's answer: which server the test channel copies, and the ones it could. */
  const previewServer = (source: CopySource, choices: CopyChoice[]) => ({
    copying: source.kind === "copy" ? { guild: source.guild, name: source.name, iconUrl: source.iconUrl, chosen: source.chosen } : null,
    ...(source.kind === "made-up" && source.problem ? { problem: source.problem } : {}),
    ...(source.kind === "made-up" && source.tried ? { tried: source.tried } : {}),
    madeUpChosen: source.kind === "made-up" && source.chosen && !source.tried,
    choices: choices.map(({ guild, name, iconUrl, ready, addUrl }) => ({ guild, name, iconUrl, ready, ...(!ready && addUrl ? { addUrl } : {}) })),
  });
  const appsOn = () => {
    if (!config.apps) throw new ApiError(503, "apps_unavailable", "Bring-your-own Discord apps are not configured on this server");
    return config.apps;
  };
  /**
   * A step of connecting an own app (checking its token, connecting it), logged as `app_setup` with how it went: `ok`,
   * or the error's code (invalid_token, not_owner, taken, limit, endpoint, ...), and once it worked the app's flags (its
   * intents), for the setup funnel. Never the token.
   */
  const setupStep = async <T extends { applicationId: string; flags: number }>(step: "check" | "connect", user: string, run: () => Promise<T>): Promise<T> => {
    try {
      const done = await run();
      console.log(JSON.stringify({ type: "app_setup", step, user, outcome: "ok", app: done.applicationId, flags: done.flags }));
      return done;
    } catch (error) {
      const outcome = error instanceof AppError || error instanceof ApiError ? error.code : "error";
      console.log(JSON.stringify({ type: "app_setup", step, user, outcome }));
      throw error;
    }
  };
  /** An app's view: its install link asks for what its bot needs; "Add to my apps" when its release has a userInstall command. */
  const viewOf = async (record: Parameters<typeof appView>[0], interactionsUrl: string) => appView(record, interactionsUrl,
    record.bot ? await bots.permissions(record.bot, "own") : undefined, record.bot && record.status === "ready" ? await bots.userInstallLink(record.bot) : null);
  const app = async (record: Parameters<typeof appView>[0]) => ok(S.DiscordApp, await viewOf(record, appsOn().interactionsUrl(record.applicationId)));

  /**
   * The link to Discord's screen for the user's bot, which picks the server; the bot's page picks the channel after.
   * `guild`: a server the person picked here (or camel-builder's request named), locked on Discord's screen; without
   * one, nothing is preselected (Discord's own dropdown: two servers with near-identical names were easy to mix up).
   * `request`, the chat's install request it answers; `all`, it hears every channel of the server it is added to
   * (ALL_CHANNELS), with no channel to pick. A bot under its own app needs its client secret, and our redirect among
   * its app's OAuth2 redirects (else Discord refuses the screen): without either, 409, and its page picks instead.
   * `via`, where the link was made (InstallVia), goes in its state for the callback's logs and its page.
   */
  const installLink = async (user: string, bot: string, guild: string | undefined, request: string | undefined, all: boolean, via: InstallVia, testSettings?: string[]) => {
    const app = (await bots.get(user, bot)).app;
    if (app && !app.oneScreenInstall) throw new ApiError(409, "needs_client_secret", "Add the app's client secret first (Settings), or pick the channel here");
    if (app && config.apps && !(await config.apps.hasRedirect(app.id, installRedirect))) {
      throw new ApiError(409, "needs_redirect", `Add ${installRedirect} under Redirects on ${app.name}'s OAuth2 page in Discord's developer portal (https://discord.com/developers/applications/${app.id}/oauth2) and save, or pick the channel here`);
    }
    let selection: InstallSelection | undefined;
    if (testSettings) {
      const offer = await bots.testSettings(user, bot, true);
      selection = { t: testSettings, th: testSettingsHash(selectedTestSettings(offer, testSettings)) };
    }
    const state = auth.seal(Buffer.from(JSON.stringify({
      b: bot, u: user, e: Date.now() + INSTALL_MS, v: via, ...(app ? { a: app.id } : {}),
      ...(request ? { r: request } : {}), ...(all ? { c: 1 } : {}), ...selection,
    })).toString("base64url"));
    console.log(JSON.stringify({ type: "install_link_made", bot, owner: user, via, app: app?.id ?? null, guild: guild ?? null, ...(request ? { request } : {}) }));
    // On the shared app: every camel bot's in the server too (Discord sets camel's role there to what is ticked); with
    // no server picked, those of the servers the user's bots are in.
    const permissions = app ? await bots.permissions(bot) : guild ? await bots.serverPermissions(guild, bot) : await bots.unpickedPermissions(user, bot);
    return installUrl({ clientId: app?.id ?? config.discord.clientId, redirectUri: installRedirect, state, permissions, ...(guild ? { guildId: guild } : {}) });
  };

  const team = new Set(config.ops?.team ?? []);
  /** Public invite lookups, per client per minute. */
  const clock = config.now ?? Date.now;
  const apiState = config.state;
  const liveStreams = apiState?.liveStreams ?? new Map<string, Array<{ token: symbol; expiresAt: number }>>();
  const livePollMs = config.live?.pollMs ?? LIVE_POLL_MS;
  const liveMaxMs = config.live?.maxMs ?? LIVE_MAX_MS;
  const liveAccessCheckMs = config.live?.accessCheckMs ?? LIVE_ACCESS_CHECK_MS;
  const liveMaxPerUser = config.live?.maxPerUser ?? LIVE_MAX_PER_USER;
  const referralLookups = new ClientLimit(30, clock, apiState?.referralLookups);
  /** Code attempts, per signed-in user per minute. */
  const creatorApplications = new ClientLimit(10, clock, apiState?.creatorApplications);
  const creatorCodeChecks = new ClientLimit(30, clock, apiState?.creatorCodeChecks);
  const testServerEvents = new ClientLimit(TEST_SERVER_EVENTS_PER_MINUTE, clock, apiState?.testServerEvents);
  const creatorVideos = new ClientLimit(10, clock, apiState?.creatorVideos);
  const rewardRedemptions = new ClientLimit(10, clock, apiState?.rewardRedemptions);
  const dictations = new ClientLimit(20, clock, apiState?.dictations);
  const autocompleteSessions = new ClientLimit(AUTOCOMPLETE_SESSIONS_PER_MINUTE, clock, apiState?.autocompleteSessions);
  const decodeFileNameHeader = (request: Request): string => {
    const raw = request.headers.get("x-file-name") ?? "";
    if (!raw) return "file";
    try {
      return decodeURIComponent(raw) || "file";
    } catch {
      throw badRequest("Invalid x-file-name header encoding");
    }
  };
  /**
   * POST /api/app-error and /activity/api/app-error, from one client: APP_ERROR_PER_CLIENT a minute (anyone can send
   * one). An Activity's client is its person when it has a session: everyone in Discord comes through its proxy's addresses.
   */
  const publicLimits = config.publicRequestLimiter ?? new PublicApiLimits(clock);
  let cachedOpsTools: ReturnType<typeof opsTools> | undefined;
  const getOpsTools = () =>
    (cachedOpsTools ??= config.ops
      ? opsTools(config.ops.db, config.ops.team, { gptCostMultiplier: config.creditLedger?.credits?.gptCostMultiplier, triage: config.ops.triage, referrals: config.ops.referrals, rewards: config.ops.rewards, runtime: config.ops.runtime, journey: { enabled: !!config.journey, exportConfigured: !!config.journey?.config.exportSecret } })
      : []);
  /** The signed-in member of the team: anyone else, 403; signed out, 401. Checked on every request, as /ops/mcp does. */
  const teamMember = (context: Context): Session => {
    const session = signedIn(context);
    if (!team.has(session.user.id)) throw new ApiError(403, "not_team", "camelBots operations is for the camelBots team only");
    return session;
  };

  let cachedMcp: ((request: Request) => Promise<Response>) | undefined;
  const getMcp = config.mcp && config.builder
    ? () => (cachedMcp ??= createMcp({ db: config.mcp!.db, oauth: config.mcp!.oauth, bots, builder: config.builder!, camelRun: config.mcp!.camelRun, publicUrl: config.publicUrl,
        installLink: (user, bot, guild) => installLink(user, bot, guild, undefined, false, "mcp"),
        pickedHere: (owner, bot, guild, channel) => config.builder!.pickedHere(owner, bot, guild, channel),
        helloOffer: async (owner, bot, resumed) => { await config.firstUsers?.offer(owner, bot, resumed ? "builder" : "elsewhere", "dm"); },
        ...(config.mcp!.turnWaitMs ? { turnWaitMs: config.mcp!.turnWaitMs } : {}), ...(config.paidCredits ? { paidCredits: config.paidCredits } : {}) }))
    : undefined;

  const routes: Route<Context>[] = [];
  const route = (method: string, path: string, handler: Handler) => routes.push({ method, path, handler });
  registerBillingRoutes(route, { signedIn, stripePurchases: config.stripePurchases });

  /**
   * A sign-in with Discord starting: to Discord's page, with the cookie that marks this browser as the one it started
   * in (Auth.startCookie). Where it started from is read from this request as the browser sent it: a page of this site
   * (Sec-Fetch-Site same-origin, or, from a browser that doesn't send that, a Referer of this site) or a link.
   */
  const signin = async (request: Request, next?: string, from?: { prompt: string | null; ref: string | null; referral?: string | null }, agreed = false) => {
    const site = request.headers.get("sec-fetch-site"), referer = request.headers.get("referer");
    const fromPage = site !== null ? site === "same-origin" : !!referer && URL.canParse(referer) && new URL(referer).origin === origin;
    const begun: SigninStart = { started: fromPage ? "page" : "link", ...browserOf(request.headers.get("user-agent")) };
    let prepared = { request, cookie: null as string | null };
    if (config.journey) await config.journey.safely(async () => { prepared = await config.journey!.prepareAuth(request); });
    const location = await auth.start(next, from, prepared.request, agreed, begun);
    const response = new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
    if (prepared.cookie) response.headers.append("set-cookie", prepared.cookie);
    const started = auth.startCookie(location);
    if (started) response.headers.append("set-cookie", started);
    return response;
  };

  const publicLinks = () => {
    if (!config.publicLinks) throw new ApiError(404, "public_links_off", "Public links are off.");
    return config.publicLinks;
  };
  const publicFailed = (message = LINK_OFF, status = 400, code?: string) => installPage({ ok: false, title: message.replace(/\.$/, ""), detail: message, links: code ? [{ label: "Start again", href: `/b/${code}/add` }] : [] }, status);
  const publicPreview = async (code: string, kind?: PublicTextKind) => {
    const value = await publicLinks().publicBot(code);
    return publicLinkPreview(value.bot, config.publicUrl, kind ? publicTextTitle(kind) : undefined);
  };
  const reportLimit = new ClientLimit(5, clock, apiState?.reportLimit);
  route("GET", "/api/bots/:id/public-link", async (_request, params, context) => {
    const links = publicLinks();
    const { bot } = await worked(context, params);
    return ok(S.PublicLink, await links.view(bot));
  });
  route("PUT", "/api/bots/:id/public-link", async (_request, params, context) => {
    const links = publicLinks();
    const { session, bot } = await owned(context, params);
    return ok(S.PublicLink, await links.turnOn(bot, session.user.id));
  });
  route("DELETE", "/api/bots/:id/public-link", async (request, params, context) => {
    const links = publicLinks();
    const { session, bot } = await owned(context, params);
    return ok(S.PublicLink, await links.turnOff(bot, session.user.id, new URL(request.url).searchParams.get("remove") === "1"));
  });
  route("POST", "/api/bots/:id/public-link/code", async (_request, params, context) => {
    const links = publicLinks();
    const { session, bot } = await owned(context, params);
    return ok(S.PublicLink, await links.turnOn(bot, session.user.id, true));
  });
  route("PUT", "/api/bots/:id/public-texts/:kind", async (request, params, context) => {
    const links = publicLinks(), { session, bot } = await owned(context, params);
    const kind = S.PublicTextKind.safeParse(params.kind);
    if (!kind.success) throw notFound();
    const input = await body(request, S.PutPublicText, (issue, value) => issue.code === "too_big" && issue.path[0] === "text"
      ? publicTextTooLong(bot, session.user.id, (value as { text: string }).text.length) : undefined);
    return ok(S.PublicLink, await links.setText(bot, session.user.id, kind.data, input.text));
  });
  route("DELETE", "/api/bots/:id/public-texts/:kind", async (_request, params, context) => {
    const links = publicLinks(), { session, bot } = await owned(context, params);
    const kind = S.PublicTextKind.safeParse(params.kind);
    if (!kind.success) throw notFound();
    return ok(S.PublicLink, await links.setText(bot, session.user.id, kind.data, null));
  });
  route("GET", "/api/bots/:id/public-servers", async (request, params, context) => {
    const links = publicLinks();
    const { bot } = await worked(context, params), query = new URL(request.url).searchParams;
    return ok(S.PublicServers, await links.servers(bot, query.get("q") ?? "", query.get("cursor")));
  });
  route("DELETE", "/api/bots/:id/public-servers/:guild", async (_request, params, context) => {
    const links = publicLinks();
    const { session, bot } = await worked(context, params);
    await links.remove(bot, params.guild, session.user.id);
    return new Response(null, { status: 204 });
  });
  route("GET", "/api/public-bots/:code", async (_request, params) => {
    const links = publicLinks(), row = await links.page(params.code);
    console.log(JSON.stringify({ type: "public_link", stage: "view", bot: row.bot }));
    const value = { ...await links.publicBot(params.code, row), dashboard: config.pagesEnabled !== false && !!pages && await links.dashboard(row) };
    if (row.app) return ok(S.PublicBot, { ...value, addUrl: `/b/${params.code}/add` });
    const permissions = botPermissions(row.manifest, { sharedApp: true });
    const claim: UseClaim = { k: "use", c: params.code, capabilities: value.bot.asks, q: String(permissions), a: String(permissions), e: Date.now() + INSTALL_MS };
    const token = auth.seal(Buffer.from(JSON.stringify({ k: "public-page", e: Date.now() + 10 * 60_000, claim })).toString("base64url"));
    return ok(S.PublicBot, { ...value, addUrl: `/b/${params.code}/add?t=${encodeURIComponent(token)}` });
  });
  for (const kind of ["terms", "privacy"] as const) route("GET", `/api/public-bots/:code/${kind}`, async (_request, params) => {
    return ok(S.PublicBotText, await publicLinks().publicText(params.code, kind));
  });
  route("POST", "/api/public-bots/:code/report", async (request, params) => {
    const links = publicLinks(), input = await body(request, S.PublicBotReport);
    if (!reportLimit.take(clientIp(request))) {
      limitHit("public_reports", null, null, 5);
      throw new ApiError(429, "public_report_limited", "Too many reports. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    }
    await links.report(params.code, input.reason, input.detail, clientIp(request), input.page);
    return new Response(null, { status: 204 });
  });
  route("GET", "/b/:code/picture", async (_request, params) => {
    const row = await publicLinks().page(params.code);
    // Its own app's page shows the app's avatar from Discord's CDN: Camel's-app uploads stay hidden.
    const found = !row.app && row.picture_hash && await bots.pictureFile(row.bot, row.picture_hash);
    if (!found) throw notFound();
    return new Response(new Uint8Array(found.bytes), { headers: { "content-type": found.type, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  });
  // Keep the public code as the sign-up ref; a redirect must not expose the bot's internal id either.
  route("GET", "/b/:code/make", async (_request, params) => {
    const row = await publicLinks().page(params.code).catch(() => null);
    console.log(JSON.stringify({ type: "public_link", stage: "make", bot: row?.bot ?? null }));
    return new Response(null, { status: 302, headers: { location: row ? `/new?ref=public-${params.code}` : "/new?ref=public-link-off", "cache-control": "no-store" } });
  });
  route("GET", "/b/:code/add", async (request, params) => {
    const links = publicLinks();
    try {
      const row = await links.page(params.code);
      if (isDiscordPreview(request.headers.get("user-agent"))) return await publicPreview(params.code);
      if (row.app) {
        console.log(JSON.stringify({ type: "public_link", stage: "add", bot: row.bot }));
        return new Response(null, { status: 302, headers: { location: appInstallUrl(row.app, undefined, botPermissions(row.manifest, { sharedApp: false })), "cache-control": "no-store" } });
      }
      const guild = new URL(request.url).searchParams.get("guild");
      if (guild && !/^\d{15,21}$/.test(guild)) throw badRequest("Pick a server from Discord.");
      const query = new URL(request.url).searchParams;
      // A page token or a confirmation posted elsewhere (bot code can fetch both) must still take the person through
      // our own page: the public page, or the confirm page for that server. A real click on either comes from this site.
      if ((query.has("t") || query.has("confirmed")) && request.headers.has("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin") {
        const again = query.has("confirmed") && guild ? `/b/${params.code}/add?guild=${guild}` : `/b/${params.code}`;
        return new Response(null, { status: 302, headers: { location: again, "cache-control": "no-store" } });
      }
      const confirmed = query.get("confirmed"), token = confirmed ?? query.get("t");
      let claim: UseClaim;
      if (token) {
        let proof: { k: string; e: number; claim: UseClaim } | null = null;
        try { const sealed = auth.unseal(token); proof = sealed ? JSON.parse(Buffer.from(sealed, "base64url").toString()) : null; } catch {}
        if (proof?.k !== (confirmed ? "public-grant" : "public-page") || !Number.isFinite(proof.e) || proof.e <= Date.now() || proof.claim?.c !== params.code || (proof.claim.g ?? null) !== guild || proof.claim.e <= Date.now()) {
          return confirmed ? publicFailed("This confirmation expired or the server changed. Start again.")
            : new Response(null, { status: 302, headers: { location: `/b/${params.code}`, "cache-control": "no-store" } });
        }
        claim = { ...proof.claim, ...(confirmed ? { confirmed: true } : {}) };
      } else if (guild) {
        // This page shows released abilities without looking up the server's consent.
        const permissions = botPermissions(row.manifest, { sharedApp: true });
        claim = { k: "use", c: params.code, g: guild, capabilities: declaredCapabilities(row.manifest), q: String(permissions), a: String(permissions), e: Date.now() + INSTALL_MS };
        const marker = auth.seal(Buffer.from(JSON.stringify({ k: "public-grant", e: Date.now() + 10 * 60_000, claim })).toString("base64url"));
        return installPage({ ok: true, tab: "Allow abilities", title: `Allow ${row.name} in this server?`,
          detail: "These are the abilities it is asking for:", steps: capabilityPhrases(claim.capabilities),
          links: [{ label: "Continue to Discord", href: `/b/${params.code}/add?guild=${guild}&confirmed=${encodeURIComponent(marker)}` },
            { label: "Cancel", href: `/b/${params.code}` }] });
      } else return new Response(null, { status: 302, headers: { location: `/b/${params.code}`, "cache-control": "no-store" } });
      if (guild) claim.a = String(await bots.serverPermissions(guild, row.bot, BigInt(claim.q)));
      console.log(JSON.stringify({ type: "public_link", stage: "add", bot: row.bot }));
      return new Response(null, { status: 302, headers: { location: installUrl({ clientId: config.discord.clientId, redirectUri: installRedirect,
        state: auth.seal(Buffer.from(JSON.stringify(claim)).toString("base64url")), permissions: BigInt(claim.a),
        ...(guild ? { guildId: guild, lockGuild: true } : {}) }) } });
    } catch (error) { if (error instanceof ApiError) return publicFailed(error.message, error.status); throw error; }
  });

  // Sign-in. `ref`: where the link that opened the sign-in page came from (the sales site's LOG IN, `/?ref=nav-login`,
  // which the page's button passes on: web/src/lib/sign-in.ts), kept with the sign-in as /new's is, so an account it
  // makes gets it as `signup_ref`. Anything cleanRef refuses is dropped. `agree`: the sign-in page's button, under its
  // line "By signing in, you agree to our Terms and Privacy Policy", sends the Terms' version; the current one, from a
  // page of this app (Sec-Fetch-Site same-origin), is recorded as their agreement once the sign-in finishes. Any other
  // version, none, or the same link opened from another site or an email records nothing: they're asked in the web app.
  route("GET", "/auth/discord", async request => {
    const url = new URL(request.url), ref = cleanRef(url.searchParams.get("ref"));
    const agreed = url.searchParams.get("agree") === TERMS_VERSION && request.headers.get("sec-fetch-site") === "same-origin";
    const referral = url.searchParams.get("referral")?.trim().slice(0, 64) || null;
    return signin(request, url.searchParams.get("next") ?? undefined, ref || referral ? { prompt: null, ref, referral } : undefined, agreed);
  });
  const withCookies = (response: Response, set: Array<string | null>) => {
    for (const cookie of set) if (cookie) response.headers.append("set-cookie", cookie);
    return response;
  };
  /**
   * Record an eligible page's assignment once sign-in has finished. `lang`: the page's language (camelai.com's translated
   * pages add it), kept on the start's address for the web app.
   */
  const templateLocation = async (owner: string, path: string, lang?: string | null): Promise<string> => {
    const url = new URL(path, origin);
    const effectiveLang = startLang(lang ?? url.searchParams.get("lang"));
    const starts = config.templateStarts;
    const link = url.pathname === "/new" ? starts?.link(url.searchParams) : null;
    const arm = starts?.arm(owner);
    if (!starts || !link || !arm) return path;
    if (arm === "template") {
      const existing = await starts.reusable(owner, link.slug);
      const id = existing ?? await starts.add(owner, link.slug, link.picks, arm);
      return `/new?start=${id}${effectiveLang ? `&lang=${effectiveLang}` : ""}`;
    }
    await starts.add(owner, link.slug, link.picks, arm);
    return path;
  };
  /** A sign-in done (the callback's, or a held one finished): signed in, to the idea's new bot, its `next`, or home. */
  const signedInto = async (signed: SignedIn, status: 302 | 303, set: Array<string | null>) => {
    // Signed in from an idea's link (GET /new?prompt=): the web app makes its bot.
    const { user, idea } = signed;
    const nextPath = signed.next ?? "/";
    const nextLang = startLang(new URL(nextPath, origin).searchParams.get("lang"));
    const location = idea ? `/new?idea=${await ideas.add(user.id, idea.prompt, idea.ref)}${nextLang ? `&lang=${nextLang}` : ""}`
      : await templateLocation(user.id, nextPath, nextLang);
    auth.signinCompleted(user.id, signed.isNew, signed.ref, signed.path);
    return withCookies(new Response(null, { status, headers: { location, "set-cookie": signed.cookie } }), set);
  };
  /** A sign-in that failed: home, saying why (`/?signinError=<code>`). What fails after saving (the idea's bot) is save's. */
  const signinFailedTo = (error: unknown, ref: string | null, to: SigninTo | null, status: 302 | 303, set: Array<string | null>) => {
    const failure = SigninError.of(error, "save", ref, to);
    auth.signinFailed(failure);
    return withCookies(new Response(null, { status, headers: { location: `/?signinError=${encodeURIComponent(failure.code)}` } }), set);
  };
  // Every outcome is logged and recorded (signin_completed, with whether it made the account; signin_held, back in
  // another browser; or signin_failed, with the step it failed at), so a drop in sign-ups can be told from sign-ins
  // failing.
  route("GET", "/auth/discord/callback", async request => {
    let ref: string | null = null, to: SigninTo | null = null;
    const url = new URL(request.url);
    // The Roblox link page's Discord step comes back here too (src/api/roblox-link.ts): its state is sealed and says so
    // (`k: "rblx"`). A sign-in's state is 32 random characters, which never unseal, so no sign-in goes that way.
    const roblox = config.robloxLink?.claimOf(url.searchParams.get("state"));
    if (roblox) return config.robloxLink!.discordBack(request, url, roblox);
    const cleared = auth.startCookieCleared(url, request);
    try {
      const finished = await auth.finish(url, request);
      if (finished.held) {
        // Back in another browser than it started in: nobody is signed in until they press Finish signing in here.
        auth.signinHeld(finished);
        return withCookies(finishSigninPage(finished), [cleared]);
      }
      ref = finished.ref;
      to = finished.path.to;
      return await signedInto(finished, 302, [cleared]);
    } catch (error) {
      return signinFailedTo(error, ref, to, 302, [cleared]);
    }
  });
  // The held sign-in's page's form (src/api/finish-signin.ts). A page's own form can't send X-Requested-With, so this
  // checks it came from this site itself: its Origin, or without one Sec-Fetch-Site same-origin. Its hold must be this
  // browser's (Auth.confirm). Finish signs in, Cancel goes home signed out as before.
  route("POST", FINISH_SIGNIN_PATH, async request => {
    let ref: string | null = null, to: SigninTo | null = null;
    const cleared = auth.holdCookieCleared(request), from = request.headers.get("origin");
    try {
      if (from === null ? request.headers.get("sec-fetch-site") !== "same-origin" : from !== origin) {
        throw new SigninError(new ApiError(403, "csrf", "Cross-site request refused"), "confirm", null);
      }
      const signed = await auth.confirm(request, new URLSearchParams(await request.text()));
      if (!signed) return withCookies(new Response(null, { status: 303, headers: { location: "/" } }), [cleared]);
      ref = signed.ref;
      to = signed.path.to;
      return await signedInto(signed, 303, [cleared]);
    } catch (error) {
      return signinFailedTo(error, ref, to, 303, [cleared]);
    }
  });
  route("POST", "/auth/logout", async request => new Response(null, { status: 204, headers: { "set-cookie": await auth.logout(request) } }));
  /**
   * The callback's channel picker, after Discord's screen added the app to a server: the text channels the bot's app
   * can see there, the server's #general (or system channel) picked, and Add. It needs no session: the sealed token
   * (`k: "pick"`, made only by the callback once the owner, or the Discord account that is theirs, authorized) says
   * whose bot, which server, until when (INSTALL_MS), and where the link was made (`v`), the install request it
   * answers (`r`), and the server's system channel, name and picture (`s`, `n`, `i`). `notice`: why the last pick
   * didn't work (a private channel, say); the list is read again, so it offers what can be picked now. On a retry,
   * `tc` is how many test settings were copied before the bind failed.
   */
  type PickClaim = { k: "pick"; g: string; e: number; v?: InstallVia; r?: string; s?: string; n?: string; i?: string; o?: string; h?: string }
    & (({ b: string; u: string; p?: never; q?: never; tc?: number } & InstallSelection) | { p: string; q: string; b?: never; u?: never });
  const pickClaim = (token: string): PickClaim | null => {
    const sealed = auth.unseal(token);
    try {
      const claim = sealed ? JSON.parse(Buffer.from(sealed, "base64url").toString("utf8")) as PickClaim : null;
      return claim?.k === "pick" && (typeof claim.p === "string" ? typeof claim.q === "string" && /^\d+$/.test(claim.q) : typeof claim.b === "string" && typeof claim.u === "string") && /^\d{15,21}$/.test(claim.g) && claim.e > Date.now() ? claim : null;
    } catch { return null; }
  };
  const pickExpired = () => installPage({
    ok: false, title: "This page expired", detail: "Its link lasts 30 minutes. Add the bot again from camel bots (or the bot's card in ChatGPT): Discord's screen is quicker the second time.",
    links: [{ label: "Open camel bots", href: "/" }],
  }, 400);
  const pickPage = async (claim: PickClaim, notice?: string): Promise<Response> => {
    let publicBot: Awaited<ReturnType<PublicLinks["allowed"]>> | undefined;
    if (claim.p) {
      try { publicBot = await publicLinks().allowed(claim.p, claim.g); }
      catch (error) { if (error instanceof ApiError) return publicFailed(error.message, error.status); throw error; }
    }
    const bot = publicBot?.bot ?? claim.b!, owner = publicBot?.owner ?? claim.u!;
    notice ??= claim.o;
    const extra = claim.h ? [{ label: "Give the other bots back their permissions", href: claim.h }] : [];
    const token = auth.seal(Buffer.from(JSON.stringify(claim)).toString("base64url"));
    const server = claim.n ?? "your server";
    const guild = { id: claim.g, name: claim.n ?? null, iconUrl: claim.i ?? null };
    const again = { label: "Check again", href: `${INSTALL_PICK_PATH}?t=${encodeURIComponent(token)}` };
    const elsewhere = { label: "Wrong server? Add it to another", href: claim.p ? `/b/${claim.p}/add` : `/bots/${encodeURIComponent(bot)}/add` };
    const [name, listed] = await Promise.all([
      bots.get(owner, bot).then(found => found.name, () => null),
      bots.channels(claim.g, bot).then(channels => ({ channels }), (error: unknown) => ({ error: error instanceof ApiError ? error.message : "Couldn't read the server's channels from Discord. Try again in a moment." })),
    ]);
    if (name === null) return pickExpired();
    if ("error" in listed) {
      console.error(JSON.stringify({ type: "install_failed", stage: "pick_list", bot: claim.b, owner: claim.u, via: claim.v ?? null, guild: claim.g }));
      return installPage({ ok: false, title: `Couldn't list ${server}'s channels`, guild, detail: listed.error, ...(notice ? { notice } : {}), links: [...extra, again, elsewhere] }, 502);
    }
    const { channels } = listed;
    if (!channels.length) {
      return installPage({
        ok: false, title: `camelBot can't see a channel in ${server}`, guild, ...(notice ? { notice } : {}),
        detail: "It was added, but every text channel there is private to it. In Discord, open a channel's settings, then Permissions, add camelBot and allow View Channel and Send Messages, then check again.",
        links: [...extra, again, elsewhere],
      });
    }
    const suggested = helloChannelOf(channels, claim.s ?? null);
    return installPage({
      ok: true, title: `Added to ${server}: pick its channel`, tab: "Pick a channel", guild, ...(notice ? { notice } : {}),
      detail: `@${name} answers in the channel you pick. These are the text channels it can see there.`,
      form: {
        action: INSTALL_PICK_PATH, fields: { t: token }, label: "Add it to this channel",
        select: { name: "channel", label: "Channel", options: channels.map(channel => ({ value: channel.id, label: `#${channel.name}`, group: channel.category })), ...(suggested ? { selected: suggested.id } : {}) },
      },
      links: [...extra, elsewhere],
    });
  };
  route("GET", INSTALL_PICK_PATH, async request => {
    const claim = pickClaim(new URL(request.url).searchParams.get("t") ?? "");
    return claim ? await pickPage(claim) : pickExpired();
  });
  const installAdd = async (
    claim: { u: string; b: string; tc?: number } & InstallSelection, guild: string, channel: string,
    auto = false,
  ) => {
    const { u: user, b: bot, t: keys, th: hash } = claim;
    const outcome: Pick<InstallPage, "testSettings"> = { testSettings: claim.tc };
    const afterRelease = async () => {
      if (outcome.testSettings !== undefined || !keys?.length) return;
      try {
        const result = await bots.copyInstallTestSettings(user, bot, keys, hash ?? "");
        outcome.testSettings = keys.length;
        if (result === "copied") console.log(JSON.stringify({ type: "install_test_settings_copied", bot, count: keys.length }));
      } catch (error) {
        outcome.testSettings = "failed";
        const code = error instanceof ApiError ? error.code : undefined;
        console.error(JSON.stringify({ type: "install_test_settings_failed", bot, count: keys.length, code,
          error: error instanceof Error ? error.message : String(error) }));
      }
    };
    try {
      const added = await bots.add(user, bot, guild, channel, { auto, afterRelease });
      return { ok: true as const, added, ...outcome };
    } catch (error) {
      return { ok: false as const, error, ...outcome };
    }
  };
  // The picker's form: a page's own, which can't send X-Requested-With, so it checks where it came from as the held
  // sign-in's does (its Origin, or without one Sec-Fetch-Site same-origin); the token is the rest.
  route("POST", INSTALL_PICK_PATH, async (request, _params, context) => {
    const from = request.headers.get("origin");
    if (from === null ? request.headers.get("sec-fetch-site") !== "same-origin" : from !== origin) {
      return installPage({ ok: false, title: "It wasn't added", detail: "That form came from another site.", links: [{ label: "Open camel bots", href: "/" }] }, 403);
    }
    const form = new URLSearchParams(await request.text());
    const claim = pickClaim(form.get("t") ?? "");
    if (!claim) {
      console.error(JSON.stringify({ type: "install_failed", stage: "pick_expired", bot: null }));
      return pickExpired();
    }
    const channel = form.get("channel") ?? "";
    if (claim.p !== undefined) return /^\d{15,21}$/.test(channel) ? publicBind(claim, channel) : pickPage(claim, "Pick a channel from the list.");
    const session = context.session?.user.id === claim.u ? "owner" : context.session ? "other" : "none";
    const fields = { bot: claim.b, owner: claim.u, via: claim.v ?? null, guild: claim.g, session };
    if (!/^\d{15,21}$/.test(channel)) return pickPage(claim, "Pick a channel from the list.");
    const result = await installAdd(claim, claim.g, channel);
    if (!result.ok) {
      const { error, testSettings } = result;
      const problem = error instanceof ApiError ? error : undefined;
      if (!problem && typeof testSettings !== "number") throw error;
      // A private channel (channel_hidden), or one gone or not a text channel (invalid_request): the list again, without it.
      console.error(JSON.stringify({ type: "install_failed", stage: problem?.code === "draft_invalid" ? "release" : "pick", ...fields, channel,
        code: problem?.code, status: problem?.status, ...(problem ? {} : { error: error instanceof Error ? error.message : String(error) }) }));
      const { t: _keys, th: _hash, ...pick } = claim;
      return pickPage(typeof testSettings === "number" ? { ...pick, tc: testSettings } : claim, problem?.message ?? installBindFailed);
    }
    const { added, testSettings } = result;
    console.log(JSON.stringify({ type: "install_completed", ...fields, app: added.app?.id ?? null, channel, where: "page" }));
    // camel-builder's call that asked for it goes on, told where (the request the link answers, or any it has open).
    const resumed = config.builder
      ? await (claim.r ? config.builder.installed(claim.u, claim.r, claim.g, channel) : config.builder.pickedHere(claim.u, claim.b, claim.g, channel)).catch(error => {
        console.error(JSON.stringify({ type: "install_failed", stage: "request_answer", ...fields, error: (error as Error).message }));
        return false;
      })
      : false;
    await config.firstUsers?.offer(claim.u, claim.b, resumed ? "builder" : "elsewhere", "dm").catch(error =>
      console.error(JSON.stringify({ type: "hello_offer_failed", bot: claim.b, error: (error as Error).message })));
    const binding = added.bindings.find(entry => entry.channelId === channel);
    const steps = await bots.nextSteps(claim.b).catch(() => ({ needsChannel: true, voice: null }));
    const where = `#${binding?.channelName ?? "your channel"}`;
    return installPage({
      ok: true, title: `@${added.name} is live in ${where}`, tab: "Added to Discord", testSettings, guild: { id: claim.g, name: binding?.guildName ?? claim.n ?? null, iconUrl: claim.i ?? null },
      detail: `On ${binding?.guildName ?? claim.n ?? "your server"}. Type / in ${where} to use its commands, and ask a friend to try it.${claim.v === "mcp" ? " Go back to ChatGPT: it's added, and the bot's card shows it." : ""}`,
      ...(steps.voice ? { steps: voiceChecklist(steps.voice) } : {}),
      links: [{ label: "Open in Discord", href: `https://discord.com/channels/${claim.g}/${channel}` }, { label: "Open camel bots", href: `/bots/${encodeURIComponent(claim.b)}` }],
    });
  });
  /**
   * Back from Discord's install screen. The state says whose bot it is and where it was started; the person may come
   * back to another browser than they started in (Discord's own in-app one, say), so it is theirs when this browser is
   * signed in as them, or when the Discord account that just authorized (identify) is theirs. Signed in as them, the
   * bot's page says how it went; otherwise a page of its own does, which needs no session. Every outcome is logged
   * (install_completed, or install_failed with its stage); secrets and codes never are.
   */
  /**
   * Discord's screen came back from a bot's authorize link (src/discord/authorizations.ts): the person allowed its own
   * app to add them to servers. Their tokens are kept (never shown), and the bot's `authorized` handler runs once, keyed
   * by the link's nonce. Every outcome is a page of its own (they are not signed in to camel bots, nor need to be).
   */
  const authorized = async (request: Request, url: URL, claim: AuthorizeClaim): Promise<Response> => {
    const log = (outcome: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ type: "bot_authorized", outcome, bot: claim.b, app: claim.a, ...fields }));
    const page = (ok: boolean, title: string, detail: string, status = ok ? 200 : 400) => installPage({ ok, tab: ok ? "Authorized" : "Not authorized", title, detail, links: [] }, status);
    if (!config.authorizations) return page(false, "This link doesn't work here", "Ask the bot for a new one.", 404);
    if (typeof claim.b !== "string" || typeof claim.a !== "string" || typeof claim.n !== "string" || typeof claim.e !== "number" || claim.e < Date.now()) {
      log("expired");
      return page(false, "This link expired", "Ask the bot for a new one: they last 30 minutes.");
    }
    const code = url.searchParams.get("code");
    if (!code) {
      log("declined", { discordError: url.searchParams.get("error") });
      return page(false, "Not authorized", "Nothing changed. If you meant to allow it, ask the bot for a new link.");
    }
    try {
      const { user, scopes } = await config.authorizations.store.complete(claim, code, clientNetwork(request));
      const event: AuthorizedEvent = {
        kind: "authorized", bot: claim.b, guild: null, channel: null, at: Date.now(), scopes, ...(claim.d ? { data: claim.d } : {}),
        user: { id: user.id, name: user.global_name ?? user.username, avatar: avatarUrl(user) },
      };
      await config.authorizations.dispatch(event, `authorized:${claim.b}:${claim.n}`);
      log("ok", { user: user.id });
      return page(true, "You're all set", "The bot can now add you to its servers. You can close this tab and go back to Discord.");
    } catch (error) {
      log("failed", { error: error instanceof AuthorizationError ? error.code : (error as Error).message });
      return page(false, "Not authorized", error instanceof AuthorizationError ? error.message : "Something went wrong. Try the link again in a moment.", error instanceof AuthorizationError ? 400 : 500);
    }
  };

  type UseClaim = { capabilities: string[]; k: "use"; c: string; q: string; a: string; e: number; g?: string; confirmed?: true };
  const publicSuccess = async (claim: PickClaim, channel: string, added: Awaited<ReturnType<typeof bots.bind>>) => {
    const binding = added.bindings.find(b => b.guildId === claim.g && (channel === ALL_CHANNELS || b.channelId === channel));
    return installPage({ ok: true, title: channel === ALL_CHANNELS ? `@${added.name} is in every channel` : `@${added.name} is in #${binding?.channelName ?? "your channel"}`,
      detail: `On ${binding?.guildName ?? claim.n ?? "your server"}. Type / there to use its commands.`,
      ...(claim.o ? { notice: claim.o } : {}),
      links: [{ label: "Open in Discord", href: `https://discord.com/channels/${claim.g}${channel === ALL_CHANNELS ? "" : `/${channel}`}` },
        { label: "Make your own bot", href: `/b/${claim.p}/make` },
        ...(claim.h ? [{ label: "Give the other bots back their permissions", href: claim.h }] : [])],
    });
  };
  const publicBind = async (claim: PickClaim, channel: string) => {
    try {
      const added = await publicLinks().bind(claim.p!, claim.g, channel, channel === ALL_CHANNELS, { expires: claim.e, permissions: BigInt(claim.q!) });
      return publicSuccess(claim, channel, added);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code === "public_add_expired") return publicFailed(error.message, error.status, claim.p);
      if (error.code === "bot_at_limit" || error.code === "tier_limit" || error.code === "link_off" || error.code === "public_links_off" || error.code === "public_server_blocked") return publicFailed(error.message, error.status);
      const row = await publicLinks().live(claim.p!);
      return pickPage(claim, error.code === "conflict" ? `This server already has a Camel bot called ${row.name}.` : error.message);
    }
  };
  const publicInstalled = async (request: Request, url: URL, state: string, claim: UseClaim): Promise<Response> => {
    try {
      const links = publicLinks();
      if (!Array.isArray(claim.capabilities) || !claim.capabilities.every(c => typeof c === "string") || typeof claim.c !== "string" || typeof claim.q !== "string" || !/^\d+$/.test(claim.q) || typeof claim.a !== "string" || !/^\d+$/.test(claim.a) || !Number.isFinite(claim.e) || claim.e <= Date.now()) return publicFailed("This install link expired. Start again.");
      const row = await links.live(claim.c);
      const redirect = readInstallRedirect(url, state);
      if (!redirect.ok) return publicFailed(redirect.error);
      if (claim.g && claim.g !== redirect.guildId) return publicFailed("The server changed. Start again.");
      // Anyone can open a public link: its installs count apart from owners' for the guard, by the network they come from.
      const guard = { who: "public-install", actor: clientNetwork(request) } as const;
      const installed = await completeInstall({ ...config.discord, clientId: config.discord.clientId, clientSecret: config.discord.clientSecret,
        redirectUri: installRedirect, code: redirect.code, guildId: redirect.guildId, guard });
      const { guildId, guild, legacyWebhook } = installed;
      // Exchange first, then check again: the maker may have turned it off while Discord was open.
      await links.allowed(claim.c, guildId);
      if (legacyWebhook) void deleteInstallWebhook(legacyWebhook.webhook, { ...config.discord, guard }).catch(() => {});
      const was = await directory.isInstalled(guildId);
      const union = await sharedAppPermissions(links.db, guildId, [], [row.bot], true);
      const ticked = (installed.permissions ?? 0n) & BigInt(claim.a);
      if (installed.permissions == null) console.warn(JSON.stringify({ type: "public_link", stage: "no_managed_role", bot: row.bot, guild: guildId }));
      const capabilities = installed.permissions == null ? [] : grantedCapabilities(claim.capabilities, ticked);
      const missing = was && (ticked & union) !== union;
      // Discord sets camelBot's role to exactly what a screen ticks: the grant asks for every Camel bot's there, this one's too.
      const everyone = union | botPermissions(row.manifest, { sharedApp: true });
      await directory.guildInstalled(guildId, guild.name ?? "");
      const expires = Date.now() + INSTALL_MS;
      const added = await links.installed(claim.c, guildId, installed.installer, expires, { permissions: ticked & BigInt(claim.q), capabilities, confirmed: claim.confirmed === true && claim.g === guildId });
      if ("confirm" in added && added.confirm) return new Response(null, { status: 302, headers: { location: `/b/${claim.c}/add?guild=${guildId}`, "cache-control": "no-store" } });
      if (added.updated) return installPage({ ok: true, title: `Updated: ${added.name} can now ${capabilityPhrases(added.capabilities).map(p => p[0]!.toLowerCase() + p.slice(1)).join(", ") || "use only what needs no consent"} in ${guild.name ?? "your server"}.`, detail: "You can close this tab and go back to Discord.", links: [] });
      const pick: PickClaim = { k: "pick", g: guildId, e: expires, p: claim.c, q: String(ticked & BigInt(claim.q)),
        ...(guild.name ? { n: guild.name } : {}), ...(guild.iconUrl ? { i: guild.iconUrl } : {}), ...(guild.systemChannelId ? { s: guild.systemChannelId } : {}),
        ...(missing ? { o: "The other Camel bots in this server need their permissions back.", h: grantUrl(config.discord.clientId, guildId, everyone) } : {}) };
      return await (added.needsChannel ? pickPage(pick) : publicBind(pick, ALL_CHANNELS));
    } catch (error) {
      if (error instanceof ApiError || error instanceof InstallExchangeError) return publicFailed(error.message, error instanceof ApiError ? error.status : 400);
      // Held by the guard (Discord refused too many installs just now), as on an owner's install.
      if (error instanceof DiscordHeldError) return publicFailed("Discord is busy right now. Try again in a few minutes.", 503);
      throw error;
    }
  };

  route("GET", "/auth/install/callback", async (request, _params, context) => {
    const url = new URL(request.url);
    const state = url.searchParams.get("state") ?? "";
    const sealed = auth.unseal(state);
    // b: the bot, u: its owner, e: when the link expires, a: the bot's own app (else the shared one), r: the chat's
    // install request (request_install) it answers, c: every channel of the server (ALL_CHANNELS), not the one picked,
    // v: where the link was made (InstallVia), t and th: the test settings selection.
    let claim: ({ b: string; u: string; e: number; a?: string; r?: string; c?: 1; v?: InstallVia; k?: string } & InstallSelection) | null = null;
    try { claim = sealed ? JSON.parse(Buffer.from(sealed, "base64url").toString("utf8")) : null; } catch {}
    // Someone authorizing a bot's own app (its authorize link), not an install: Discord's screen came back here, as
    // camel's one redirect an own app has.
    if (claim?.k === "authz") return authorized(request, url, claim as unknown as AuthorizeClaim);
    // camel's Roblox link page's Discord step, from before it moved to the sign-in callback on 2026-11-20: refused as
    // expired, saying to start over (src/api/roblox-link.ts).
    if (claim?.k === "rblx" && config.robloxLink) return config.robloxLink.discordBack(request, url, claim as unknown as RobloxLinkClaim);
    if (claim?.k === "use") return publicInstalled(request, url, state, claim as unknown as UseClaim);
    // The channel picker's token is sealed too: never an install's state.
    if (claim?.k !== undefined) claim = null;
    const signedInAs = context.session?.user.id ?? null;
    const session = signedInAs === null ? "none" : signedInAs === claim?.u ? "owner" : "other";
    // How long ago its link was made (it lasts INSTALL_MS): a slow trip through Discord's screen shows here.
    const linkAgeMs = claim ? Date.now() - (claim.e - INSTALL_MS) : null;
    const failed = (stage: string, fields: Record<string, unknown> = {}) =>
      console.error(JSON.stringify({ type: "install_failed", stage, bot: claim?.b ?? null, owner: claim?.u ?? null, via: claim?.v ?? null, app: claim?.a ?? null, session, linkAgeMs, ...fields }));
    if (!claim || claim.e < Date.now()) {
      failed(claim ? "state_expired" : "state_invalid");
      const message = claim?.v === "mcp" ? "This install link expired: they last 30 minutes. Press Add to Discord on the bot's card in ChatGPT again for a new one."
        : "This install link expired. Start again from camel bots.";
      if (signedInAs && claim) return new Response(null, { status: 302, headers: { location: `/bots/${encodeURIComponent(claim.b)}?installError=${encodeURIComponent(message)}` } });
      return installPage({ ok: false, title: "This link expired", detail: message, links: claim ? [{ label: "Try again", href: `/bots/${encodeURIComponent(claim.b)}/add` }, { label: "Open camel bots", href: "/" }] : [{ label: "Open camel bots", href: "/" }] }, 400);
    }
    const bot = claim.b;
    const owner = signedInAs === claim.u;
    const retry = [{ label: "Try again", href: `/bots/${encodeURIComponent(bot)}/add` }, { label: "Pick the channel in camel bots", href: `/bots/${encodeURIComponent(bot)}?pick=1` }];
    /** Something went wrong: the bot's page says so (signed in as its owner), else a page of its own. */
    const fail = (message: string, guildId?: string, copied?: number) => owner
      ? new Response(null, { status: 302, headers: { location: `/bots/${encodeURIComponent(bot)}?${guildId ? `installed=1&guildId=${guildId}&` : ""}installError=${encodeURIComponent(message)}${installSettingsQuery(copied)}` } })
      : installPage({ ok: false, title: "It wasn't added", detail: message, testSettings: copied, links: retry }, 400);
    const redirect = readInstallRedirect(url, state);
    if (!redirect.ok) {
      failed("redirect", { discordError: url.searchParams.get("error") });
      return fail(redirect.error);
    }
    const discord = config.discord.apiBase ? { apiBase: config.discord.apiBase } : {};
    // Owners' installs count for the guard by the network they come from (a shared link's replays aren't its owner's).
    const guard = { who: "install", actor: clientNetwork(request) } as const;
    // The bot's own app: the code is its app's, exchanged with its client secret.
    const app = claim.a;
    let installed: Awaited<ReturnType<typeof completeInstall>>;
    try {
      const clientSecret = app ? await appsOn().clientSecret(app) : config.discord.clientSecret;
      if (!clientSecret) {
        failed("client_secret_missing");
        return fail("The app's client secret was removed. Add it again in the bot's Settings, or pick the channel in camel bots.");
      }
      installed = await completeInstall({ clientId: app ?? config.discord.clientId, clientSecret, redirectUri: installRedirect, code: redirect.code, guildId: redirect.guildId, ...discord, guard });
    } catch (error) {
      if (error instanceof InstallExchangeError) {
        failed("exchange", { discordStatus: error.status, code: error.code, redirectUri: installRedirect });
        // Reset in the portal since: forget it, so the bot's page picks channels itself again.
        if (app && (error.status === 401 || error.code === "invalid_client")) {
          await appsOn().dropClientSecret(app);
          return fail("Discord stopped accepting the app's client secret (was it reset?). Add the new one in the bot's Settings, or pick the channel in camel bots.");
        }
      } else failed("exchange", { error: (error as Error).message });
      // Held by the guard (Discord refused too many installs just now): its own words are about bots.
      return fail(error instanceof DiscordHeldError ? "Discord is busy right now. Try again in a few minutes." : (error as Error).message);
    }
    // Another browser than it started in: the Discord account that authorized must be the bot's owner's.
    if (!owner && installed.installer?.id !== claim.u) {
      failed("not_owner", { installer: installed.installer?.id ?? null });
      return fail("This link is for someone else's bot. Open it signed in to Discord as the bot's owner.");
    }
    const { guildId, guild, legacyWebhook } = installed;
    // Only Discord's identified installer can use this record to authorize a later MCP add.
    await bots.recordInstall(installed.installer?.id ?? claim.u, bot, guildId, app ?? null, claim.v ?? null, !!installed.installer)
      .catch(error => failed("record", { guild: guildId, error: (error as Error).message }));
    if (!app) {
      await directory.guildInstalled(guildId, installed.guildName ?? "").catch(error => failed("guild_installed", { guild: guildId, error: (error as Error).message }));
    }
    // A link made before webhook.incoming was dropped: its webhook goes, and the channel picked on Discord's screen counts.
    if (legacyWebhook) void deleteInstallWebhook(legacyWebhook.webhook, { ...discord, guard }).catch(error => failed("webhook_delete", { guild: guildId, channel: legacyWebhook.channelId, error: (error as Error).message }));
    const steps = await bots.nextSteps(bot).catch(() => ({ needsChannel: true, voice: null }));
    const server = guild.name ?? "your server";
    const botPage = `/bots/${encodeURIComponent(bot)}`;
    const elsewhere = { label: "Wrong server? Add it to another", href: `${botPage}/add` };
    // Every channel: asked for (camel-builder's allChannels), or a voice bot that reads no channel (its commands work in
    // every channel, so there is nothing to pick). Else the channel picked on a legacy link's screen, or none yet.
    const all = claim.c === 1 || (!legacyWebhook && !steps.needsChannel);
    if (!all && !legacyWebhook) {
      // The channel is picked next: on the bot's page when it was started in the web app and this browser is signed in
      // as the owner (it lists the server's channels the app can see); else on a page of its own here, which needs no
      // sign-in (an install from the ChatGPT app, or Discord's screen finished in another browser).
      const web = owner && claim.v !== "mcp";
      console.log(JSON.stringify({ type: "install_link", stage: "pick_channel", bot, owner: claim.u, via: claim.v ?? null, app: app ?? null, guild: guildId, session, linkAgeMs, where: web ? "web" : "page" }));
      if (web) return new Response(null, { status: 302, headers: { location: `${botPage}?installed=1&guildId=${guildId}${guild.systemChannelId ? `&suggest=${guild.systemChannelId}` : ""}` } });
      return pickPage({ k: "pick", b: bot, u: claim.u, g: guildId, e: Date.now() + INSTALL_MS,
        ...(claim.t ? { t: claim.t, th: claim.th } : {}), ...(claim.v ? { v: claim.v } : {}), ...(claim.r ? { r: claim.r } : {}),
        ...(guild.systemChannelId ? { s: guild.systemChannelId } : {}), ...(guild.name ? { n: guild.name } : {}), ...(guild.iconUrl ? { i: guild.iconUrl } : {}) });
    }
    const target = all ? ALL_CHANNELS : legacyWebhook!.channelId;
    // A voice bot's every channel is the install's (GuildBot.auto): no messages there until its owner picks channels.
    const result = await installAdd(claim, guildId, target, all && claim.c !== 1);
    if (!result.ok) {
      const { error, testSettings } = result;
      const code = error instanceof ApiError ? error.code : null;
      failed(code === "draft_invalid" ? "release" : "bind", { guild: guildId, channel: target, code, status: error instanceof ApiError ? error.status : null, ...(error instanceof ApiError ? {} : { error: (error as Error).message }) });
      // In the server, but not in that channel: its page opens the picker there, saying why.
      return fail(error instanceof ApiError ? error.message : installBindFailed, guildId, typeof testSettings === "number" ? testSettings : undefined);
    }
    const { added, testSettings } = result;
    const copyQuery = installSettingsQuery(testSettings);
    console.log(JSON.stringify({ type: "install_completed", bot, owner: claim.u, via: claim.v ?? null, app: app ?? null, guild: guildId, channel: target, ...(all && claim.c !== 1 ? { reason: "voice" } : {}), session, linkAgeMs, where: "callback" }));
    // camel-builder's call that asked for it goes on, told where.
    let resumed = false;
    if (claim.r && config.builder) {
      resumed = await config.builder.installed(claim.u, claim.r, guildId, target).catch(error => {
        failed("request_answer", { request: claim!.r, error: (error as Error).message });
        return false;
      });
    }
    // Its hello, at its first go-live: camel-builder offers it where its call goes on; else the success screen, signed
    // in as its owner (redirected there), or a DM card when no screen will show it.
    await config.firstUsers?.offer(claim.u, bot, resumed ? "builder" : "elsewhere", owner ? "web" : "dm").catch(error => failed("hello_offer", { error: (error as Error).message }));
    const voice = steps.voice ? voiceChecklist(steps.voice) : undefined;
    if (target === ALL_CHANNELS) {
      if (owner) {
        return new Response(null, { status: 302, headers: { location: `${botPage}?added=1&guildId=${guildId}&allChannels=1${copyQuery}` } });
      }
      return installPage({
        ok: true, title: `@${added.name} is in ${added.bindings.find(entry => entry.guildId === guildId)?.guildName ?? server}`, guild, testSettings,
        detail: claim.c === 1 ? "It hears every channel it can view there, and channels made later. Type / there to use its commands."
          : "It's a voice bot, so it needs no text channel: its commands work in every channel there.",
        ...(voice ? { steps: voice } : {}),
        links: [{ label: "Open in Discord", href: `https://discord.com/channels/${guildId}` }, { label: "Open camel bots", href: botPage }, elsewhere],
      });
    }
    if (owner) return new Response(null, { status: 302, headers: { location: `${botPage}?added=1&guildId=${guildId}&channelId=${target}${copyQuery}` } });
    const binding = added.bindings.find(entry => entry.channelId === target);
    return installPage({
      ok: true, title: `@${added.name} is in #${binding?.channelName ?? "your channel"}`, guild, testSettings,
      detail: `On ${binding?.guildName ?? server}. Type / there to use its commands.`,
      ...(voice ? { steps: voice } : {}),
      links: [{ label: "Open in Discord", href: `https://discord.com/channels/${guildId}/${target}` }, { label: "Open camel bots", href: botPage }, elsewhere],
    });
  });

  // One click to Discord's one screen for a bot (from a DM, or a card in the chat): signed out, sign in and come back;
  // a bot under its own app without a client secret goes to its page, which picks the channel. Discord fetching the
  // link for a preview gets the preview, with no sign-in begun: it fetches every link in a DM, even one that shows none.
  route("GET", "/bots/:id/add", async (request, params, context) => {
    const url = new URL(request.url);
    const go = (location: string) => new Response(null, { status: 302, headers: { location } });
    const step = (stage: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ type: "install_link", stage, bot: params.id, ...fields }));
    if (!context.session) {
      if (isDiscordPreview(request.headers.get("user-agent"))) return addLinkPreview(config.discord.clientId);
      step("signin");
      return go(`/auth/discord?next=${encodeURIComponent(url.pathname + url.search)}`);
    }
    const user = context.session.user.id;
    try { await bots.worked(user, params.id); }
    catch {
      console.error(JSON.stringify({ type: "install_failed", stage: "link_not_owner", bot: params.id, session: "other" }));
      return installPage({
        ok: false, title: "That bot isn't yours here", detail: `You're signed in to camel bots as ${context.session.user.name}, who doesn't own this bot. Sign in as its owner and try again.`,
        links: [{ label: "Sign in as someone else", href: `/auth/discord?next=${encodeURIComponent(url.pathname + url.search)}` }, { label: "Open camel bots", href: "/" }],
      }, 403);
    }
    const requestId = url.searchParams.get("request") ?? undefined;
    let guild: string | undefined, all = false;
    if (requestId) {
      const asked = config.builder && await config.builder.installRequest(user, requestId).catch(() => null);
      if (!asked || asked.bot !== params.id) {
        console.error(JSON.stringify({ type: "install_failed", stage: "link_request_expired", bot: params.id }));
        return go(`/bots/${encodeURIComponent(params.id)}?installError=${encodeURIComponent("This link expired. Ask camel-builder again, or add it here.")}`);
      }
      guild = asked.guild ?? undefined;
      all = asked.allChannels;
    }
    try {
      const link = await installLink(user, params.id, guild, requestId, all, requestId ? "chat" : "link");
      step("discord");
      return go(link);
    } catch (error) {
      if (error instanceof ApiError && (error.code === "needs_client_secret" || error.code === "needs_redirect")) {
        step("pick", { reason: error.code });
        return go(`/bots/${encodeURIComponent(params.id)}?pick=1`);
      }
      console.error(JSON.stringify({ type: "install_failed", stage: "link", bot: params.id, error: (error as Error).message }));
      throw error;
    }
  });

  // Links to share (the sales site's, say), answered with a redirect. Never cached: they depend on who is signed in.
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
  /**
   * A new bot from an idea: `/new?prompt=<idea>&ref=<source>` (ideas.ts). Opening it makes nothing. Signed out, it
   * signs in with Discord, the idea and source kept with the sign-in (an account it makes gets `signup_ref`); signed
   * in, the idea is kept, and the web app's `/new?idea=<id>` makes the bot and sends the idea to camel-builder. Without
   * a prompt, the create flow, on the link's start screen (`for`, with the add-ons in `add`: startPath) when it has one.
   */
  route("GET", "/new", async (request, _params, context) => {
    const url = new URL(request.url);
    const prompt = cleanIdea(url.searchParams.get("prompt")), ref = cleanRef(url.searchParams.get("ref")), start = startPath(url.searchParams);
    console.log(JSON.stringify({ type: "idea_link", ref, prompt: prompt !== null, session: context.session ? "user" : "none", ...(start !== "/new" ? { start } : {}) }));
    if (!context.session) return signin(request, start, prompt || ref ? { prompt, ref } : undefined);
    const lang = startLang(url.searchParams.get("lang"));
    return redirect(prompt ? `/new?idea=${await ideas.add(context.session.user.id, prompt, ref)}${lang ? `&lang=${lang}` : ""}`
      : await templateLocation(context.session.user.id, start));
  });
  /**
   * A tip's email (src/ops/first-user-notices.ts): Stop these tips, by its signed link, with no sign-in. Its GET only
   * asks (a mail scanner opening the link changes nothing); the form's POST turns "Tips for getting my bots used" off.
   */
  const tipsLink = "Open camel bots, click your avatar, and turn off \u201cTips for getting my bots used\u201d.";
  route("GET", TIPS_STOP_PATH, async request => {
    const token = new URL(request.url).searchParams.get("t") ?? "";
    if (!tipsUserOf(token, value => auth.unseal(value))) return installPage({ ok: false, tab: "Tips", title: "This link doesn't work", detail: tipsLink, links: [{ label: "Open camel bots", href: "/" }] }, 400);
    return installPage({
      ok: false, tab: "Tips", title: "Stop these tips?",
      detail: "You won't get tips about getting your bots used anymore. Notices about problems with your bots still come.",
      form: { action: TIPS_STOP_PATH, fields: { t: token }, label: "Stop these tips" }, links: [{ label: "Keep them", href: "/" }],
    });
  });
  // The page's button posts its token in the form; a mail client's one-click unsubscribe (the email's List-Unsubscribe
  // header, RFC 8058) posts to the link itself, its token in the address.
  route("POST", TIPS_STOP_PATH, async request => {
    const token = new URLSearchParams(await request.text()).get("t") ?? new URL(request.url).searchParams.get("t") ?? "";
    const user = tipsUserOf(token, value => auth.unseal(value));
    if (!user) return installPage({ ok: false, tab: "Tips", title: "This link doesn't work", detail: tipsLink, links: [{ label: "Open camel bots", href: "/" }] }, 400);
    await auth.account(user, { notifyTips: false });
    return installPage({
      ok: true, tab: "Tips", title: "Tips are off",
      detail: "To turn them back on, open camel bots, click your avatar, and turn on \u201cTips for getting my bots used\u201d.", links: [{ label: "Open camel bots", href: "/" }],
    });
  });
  /**
   * Add camel to Discord: `/add?ref=<source>`, Discord's screen for the shared app as a user install (to "my apps"),
   * which needs no server and no Manage Server: `/camel create` then works in any server, DM or group DM, and camel can
   * DM the person (camel-builder in DMs). A bot goes into a server later, with its own one-screen install.
   */
  route("GET", "/add", async request => {
    const ref = cleanRef(new URL(request.url).searchParams.get("ref"));
    console.log(JSON.stringify({ type: "add_link", ref }));
    const url = new URL("https://discord.com/oauth2/authorize");
    url.search = new URLSearchParams({ client_id: config.discord.clientId, integration_type: "1", scope: "applications.commands" }).toString();
    return redirect(url.toString());
  });

  // The front door's counts (src/api/front-door.ts): views of / signed out and its sign-ins, by how the visit came. No
  // session needed, and no raw address is kept or logged. Workers use a hashed-key Durable Object budget. Past a
  // client's or the node's limit a minute, 429 and not counted.
  route("POST", "/api/front-door", async request => {
    await publicLimits.take("front_door", clientIp(request));
    const { event, source } = await bodyLimited(request, S.FrontDoorEvent, TELEMETRY_BODY_BYTES);
    if (config.frontDoor && !(await config.frontDoor.add(event, source, clientIp(request)))) {
      throw new ApiError(429, "front_door_limited", "Too many at once. Try again in a minute.", undefined, 60 - new Date().getUTCSeconds());
    }
    return new Response(null, { status: 204 });
  });

  // Ideas (GET /new?prompt=): the web app's /new?idea=<id> reads one and makes its bot, once.
  route("GET", "/api/ideas/:id", async (_request, params, context) => {
    const idea = await ideas.get(signedIn(context).user.id, params.id);
    return ok(S.Idea, { prompt: idea.prompt, botId: idea.botId });
  });
  route("POST", "/api/ideas/:id/start", async (request, params, context) => {
    const user = signedIn(context).user.id;
    const input = await body(request, S.StartIdea);
    const started = await ideas.start(user, params.id, async () =>
      (await bots.create(user, {
        name: await bots.freeName(user, input.name), description: input.description,
        ...(input.avatarEmoji ? { avatarEmoji: input.avatarEmoji } : {}), ...(input.avatarColor ? { avatarColor: input.avatarColor } : {}),
      })).id);
    return ok(S.IdeaStarted, { bot: await bots.get(user, started.botId), created: started.created }, started.created ? 201 : 200);
  });

  route("GET", "/api/template-starts/:id", async (_request, params, context) => {
    if (!config.templateStarts) throw notFound();
    const start = await config.templateStarts.get(signedIn(context).user.id, params.id);
    return ok(S.TemplateStart, { slug: start.slug, picks: start.picks, arm: start.arm, botId: start.bot });
  });
  route("POST", "/api/template-starts/:id/start", async (request, params, context) => {
    if (!config.templateStarts) throw notFound();
    const user = signedIn(context).user;
    const input = await body(request, S.StartTemplate);
    if (input.locale) await auth.account(user.id, { preferredLocale: input.locale }).catch(error => {
      console.error(JSON.stringify({ type: "template_start_locale_failed", user: user.id, error: (error as Error).message }));
    });
    const started = await config.templateStarts.start(user.id, params.id, input.pickedMessage ?? null, async start => {
      const entry = TEMPLATE_STARTS[start.slug];
      if (!entry) throw notFound();
      const identity = input.appId ? { appId: input.appId }
        : { name: await bots.freeName(user.id, input.name!), ...(input.picture ? { picture: input.picture } : {}) };
      const bot = await bots.create(user.id, {
        ...identity, description: input.description,
        ...(input.avatarEmoji ? { avatarEmoji: input.avatarEmoji } : {}), ...(input.avatarColor ? { avatarColor: input.avatarColor } : {}),
      });
      if (!bot.app && input.look !== false) {
        const avatar = input.picture ?? input.lookAvatar;
        const bio = input.lookBio || undefined;
        try { await bots.saveServerProfile(user.id, bot.id, { ...(avatar ? { avatar } : {}), ...(bio ? { bio } : {}) }); }
        catch (error) { console.error(JSON.stringify({ type: "template_start_profile_failed", bot: bot.id, error: (error as Error).message })); }
      }
      const templated = config.builder ? await config.builder.startTemplate(bot, entry.templates, user.id) : false;
      if (templated && entry.demo) {
        try {
          const demo = await bots.preview(user, bot.id, entry.demo, { actor: "builder" });
          if (demo.outcome && !demo.outcome.ok) console.error(JSON.stringify({ type: "template_start_demo_failed", bot: bot.id }));
        } catch (error) {
          console.error(JSON.stringify({ type: "template_start_demo_failed", bot: bot.id, error: (error as Error).message }));
        }
      }
      return { bot: bot.id, templated };
    });
    return ok(S.TemplateStarted, { bot: await bots.get(user.id, started.bot), created: started.created, templated: started.templated }, started.created ? 201 : 200);
  });

  /**
   * The person's credits for /api/me (the account menu): balance, plan and the store's link; null while paid credits
   * are off (then /api/me has none). camelRun slow or down never holds /api/me up: past WALLET_WAIT_MS (or failing) the
   * balance and plan are null, and the store's link is still there.
   */
  const creditsOf = async (user: string) => {
    const paid = config.paidCredits;
    if (!paid) return null;
    const store = storeUrl(paid.applicationId);
    const { pack500, pack1000, pack2500, plan, pro } = paid.skus.sku;
    const url = (sku: string) => storeUrl(paid.applicationId, sku);
    const products = { pack500: url(pack500), pack1000: url(pack1000), pack2500: url(pack2500), plan: url(plan), ...(pro ? { pro: url(pro) } : {}) };
    const freePeriodField = config.creditLedger?.credits?.isMonthlyCovered?.(user) ? { freePeriod: "month" as const } : {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const wallet = await Promise.race([
        paid.wallet(user),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${WALLET_WAIT_MS} ms`)), WALLET_WAIT_MS); }),
      ]);
      return { balance: wallet.credits, plan: wallet.plan, store, products, ...freePeriodField };
    } catch (error) {
      console.error(JSON.stringify({ type: "wallet_read_failed", user, error: (error as Error).message }));
      return { balance: null, plan: null, store, products, ...freePeriodField };
    } finally {
      clearTimeout(timer);
    }
  };
  /** /api/me reads the account, credits and own apps together. */
  const meOf = async (user: Session["user"], change?: z.infer<typeof S.UpdateMe>) => {
    const [account, credits, usage] = await Promise.all([
      auth.account(user.id, change), creditsOf(user.id),
      config.apps?.usage(user.id).catch(error => {
        console.error(JSON.stringify({ type: "own_apps_read_failed", user: user.id, error: error instanceof Error ? error.message : String(error) }));
      }),
    ]);
    const tier: PlanTier = credits?.plan?.tier ?? (config.tierGates ? await config.tierGates.tierOf(user.id, { wallet: credits }) : "free");
    const limits = tierLimits(tier);
    const sharedActivity = config.sharedActivity?.() ?? false;
    if (!config.creators?.covered(user.id)) {
      delete account.creator;
      account.announcements = account.announcements.filter(id => id !== CREATOR_ANNOUNCEMENT);
    }
    return ok(S.Me, { ...user, ...account, tier, tierLimits: limits, ...(isFounder(user.id) ? { unlimited: true } : {}),
      ...(usage ? { ownApps: { ...usage, limit: config.tierGates?.covered(user.id) ? limits.maxByobApps : null } } : {}),
      sharedActivity, ops: team.has(user.id), ...(config.rewards?.covered(user.id) ? { rewards: true } : {}), ...(config.referrals?.covered(user.id) ? { referrals: true } : {}), ...(credits ? { credits } : {}) });
  };

  route("GET", "/api/referrals/invite/:code", async (request, params) => {
    if (!referralLookups.take(clientIp(request))) throw new ApiError(429, "rate_limited", "Too many at once. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    const invite = await config.referrals?.lookup(params.code, { count: true });
    if (!invite) throw new ApiError(404, "not_found", "This invite link doesn't work any more. You can still sign up, free.");
    return ok(S.ReferralInvite, { referrer: { name: invite.referrer.name }, rewards: config.referrals!.covered(invite.referrer.id), creator: invite.creator });
  });
  route("GET", "/api/creators/me", async (_request, _params, context) => {
    const { user } = signedIn(context);
    return ok(S.CreatorMe, config.creators ? await config.creators.status(user.id) : {
      enabled: false, status: "locked", activeDays: 0, needDays: CREATORS.minActiveDays, live: false,
      code: null, link: null, socialUrl: null, videoUrl: null, appliedAt: null, activeUntil: null, declineReason: null, declineNote: null, suggestedCode: null,
      profiles: [], videos: [],
      stats: { views: 0, signups: 0, makers: 0 }, freeAiMultiplier: CREATORS.freeAiMultiplier,
    });
  });
  route("GET", "/api/creators/code", async (request, _params, context) => {
    const { user } = signedIn(context);
    if (!creatorCodeChecks.take(user.id)) {
      limitHit("creator_code_checks", null, user.id, 30);
      throw new ApiError(429, "rate_limited", "Too many at once. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    }
    if (!config.creators) throw new ApiError(403, "not_eligible", "Creator applications are not available.");
    return ok(S.CreatorCodeCheck, await config.creators.checkCode(user.id, new URL(request.url).searchParams.get("code") ?? ""));
  });
  route("POST", "/api/creators/apply", async (request, _params, context) => {
    const { user } = signedIn(context);
    if (!creatorApplications.take(user.id)) {
      limitHit("creator_applications", null, user.id, 10);
      throw new ApiError(429, "rate_limited", "Too many at once. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    }
    if (!config.creators) throw new ApiError(403, "not_eligible", "Creator applications are not available.");
    return ok(S.CreatorMe, await config.creators.apply(user.id, await body(request, S.ApplyCreator)));
  });
  route("DELETE", "/api/creators/apply", async (_request, _params, context) => {
    const { user } = signedIn(context);
    if (!config.creators) throw new ApiError(409, "creator_state", "You have no pending creator application.");
    return ok(S.CreatorMe, await config.creators.withdraw(user.id));
  });
  route("POST", "/api/creators/videos", async (request, _params, context) => {
    const { user } = signedIn(context);
    if (!creatorVideos.take(user.id)) {
      limitHit("creator_videos", null, user.id, 10);
      throw new ApiError(429, "rate_limited", "Too many at once. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    }
    if (!config.creators) throw new ApiError(409, "creator_state", "You need an approved creator account to add videos.");
    const input = await body(request, S.AddCreatorVideo);
    return ok(S.CreatorMe, await config.creators.addVideo(user.id, input.url, input.profile));
  });
  route("POST", "/api/ops/creators/:user", async (request, params, context) => {
    teamMember(context);
    if (!config.creators) throw new ApiError(503, "unavailable", "Creator accounts are not configured.");
    return ok(S.CreatorMe, await creatorAction(config.creators, params.user, await body(request, S.OpsCreator), signedIn(context).user.name));
  });
  route("GET", "/api/rewards", async (_request, _params, context) => {
    const { user } = signedIn(context);
    if (config.rewards) return ok(S.Rewards, await config.rewards.summary(user.id));
    const now = new Date();
    return ok(S.Rewards, { enabled: false, live: false, totalCredits: 0, waitingCredits: 0,
      resetsOn: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10),
      people: { ...REWARDS.person, thisMonth: 0, earnedCredits: 0 },
      servers: { ...REWARDS.server, thisMonth: 0, earnedCredits: 0, recent: [] },
      makers: { ...REWARDS.maker, thisMonth: 0, earnedCredits: 0 },
      friendBots: { ...REWARDS.friend_bot, earnedCredits: 0, recent: [] }, codes: { earnedCredits: 0 } });
  });
  route("POST", "/api/rewards/redeem", async (request, _params, context) => {
    const { user } = signedIn(context);
    if (!rewardRedemptions.take(user.id)) throw new ApiError(429, "rate_limited", "Too many at once. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    const { code } = await body(request, S.RedeemCode);
    if (await config.referrals?.isCreatorCode(code)) return ok(S.RedeemedCode, await config.referrals!.redeemCreatorCode(user.id, code));
    if (!config.rewards?.covered(user.id)) throw new ApiError(404, "not_found", "Rewards are not available.");
    return ok(S.RedeemedCode, await config.rewards.redeem(user.id, code));
  });
  route("GET", "/api/credits/today", async (request, _params, context) => {
    const { user } = signedIn(context);
    if (!config.creditLedger) throw new ApiError(503, "credits_unavailable", "Credits can't be read here.");
    const fresh = new URL(request.url).searchParams.get("fresh");
    if (fresh !== null && fresh !== "1") throw new ApiError(400, "bad_request", "fresh is 1 when bypassing the cache");
    return ok(S.CreditsToday, await config.creditLedger.today(user.id, Date.now(), fresh === "1"));
  });
  route("GET", "/api/credits", async (request, _params, context) => {
    const { user } = signedIn(context);
    if (!config.creditLedger) throw new ApiError(503, "credits_unavailable", "Credits can't be read here.");
    const url = new URL(request.url);
    const range = url.searchParams.get("range") ?? "day";
    if (range !== "day" && range !== "week") throw new ApiError(400, "bad_request", "range is day or week");
    const before = url.searchParams.get("before");
    if (before !== null && !/^[1-9]\d{0,15}$/.test(before)) throw new ApiError(400, "bad_request", "before is an entry id from the previous page's next");
    return ok(S.CreditLedger, await config.creditLedger.view(user.id, { range, ...(before ? { before: Number(before) } : {}) }));
  });
  route("GET", "/api/referrals", async (_request, _params, context) => {
    const { user } = signedIn(context);
    if (config.referrals) return ok(S.Referrals, await config.referrals.summary(user.id, config.publicUrl));
    const now = new Date();
    return ok(S.Referrals, { enabled: false, eligible: false, link: null, waiting: 0, thisMonth: 0, cap: 10, totalCredits: 0,
      resetsOn: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10), friends: [], invitedBy: null,
      notifyReferrals: (await auth.account(user.id)).notifyReferrals });
  });

  // The user.
  route("GET", "/api/me", async (_request, _params, context) => meOf(signedIn(context).user));
  route("PATCH", "/api/me", async (request, _params, context) => {
    const { user } = signedIn(context);
    return meOf(user, await body(request, S.UpdateMe));
  });
  // Agreeing to the Terms and Privacy Policy in the web app's dialog, which shows while /api/me says termsAgreed false.
  // Only to the version they are now: a tab opened before they changed showed other words, so it reloads first.
  route("POST", "/api/me/terms", async (request, _params, context) => {
    const { user } = signedIn(context);
    if ((await body(request, S.AgreeToTerms)).version !== TERMS_VERSION) throw new ApiError(409, "terms_changed", "The Terms changed. Reload the page to read the new ones.");
    await auth.agreeToTerms(user.id, "dialog");
    return meOf(user);
  });
  // The create flow's step a user with no bots yet reached (src/shared/create-flow-steps.ts), for operations.
  route("POST", "/api/me/create-flow", async (request, _params, context) => {
    const { user } = signedIn(context);
    const { step, startScreen, idea } = await body(request, S.CreateFlowStep);
    auth.createFlowStep(user.id, step, startScreen, idea);
    return new Response(null, { status: 204 });
  });
  // After a sign-up (src/shared/app-start.ts), for operations: the web app started for this signed-in person (the
  // first time is kept), and the app couldn't start or a page failed (signed in or not: the startup screen's report
  // comes before anyone is known).
  route("POST", "/api/me/booted", async (request, _params, context) => {
    const { user } = signedIn(context);
    await auth.appBooted(user.id, (await body(request, S.AppBooted)).page, request);
    return new Response(null, { status: 204 });
  });
  route("POST", "/api/app-error", async (request, _params, context) => {
    await publicLimits.take("app_error", clientIp(request));
    const report = await bodyLimited(request, S.AppError, TELEMETRY_BODY_BYTES);
    auth.appError(context.session?.user.id ?? null, report, request);
    return new Response(null, { status: 204 });
  });
  // The camelAI community card's A/B test (src/api/community-card.ts): what happened with it, each the first time only.
  route("POST", "/api/me/community-card", async (request, _params, context) => {
    const { user } = signedIn(context);
    await auth.communityCard(user.id, (await body(request, S.CommunityCardEvent)).action);
    return new Response(null, { status: 204 });
  });
  // An announcement in the chat (src/api/announcements.ts): what happened with it, each the first time only.
  route("POST", "/api/me/announcement", async (request, _params, context) => {
    const { user } = signedIn(context);
    const { announcement, action } = await body(request, S.AnnouncementEvent);
    const recorded = await auth.announcement(user.id, announcement, action);
    return ok(S.AnnouncementRecorded, { recorded });
  });
  route("POST", "/api/me/paywall", async (request, _params, context) => {
    const { user } = signedIn(context);
    await auth.paywall(user.id, await body(request, S.PaywallEvent), request);
    return ok(S.Ok, { ok: true });
  });
  // camelBot, the shared app's own Discord user: what DMs show, and what a look falls back to (src/api/camel-bot.ts).
  route("GET", "/api/camel-bot", async (_request, _params, context) => {
    signedIn(context);
    try {
      return ok(S.CamelBot, await bots.camelBot.view());
    } catch (error) {
      console.error(JSON.stringify({ type: "camel_bot_failed", error: (error as Error).message }));
      throw new ApiError(502, "discord", "Discord didn't say who camelBot is right now");
    }
  });

  // An email of their own: a code to it, then the code back (it becomes their email, which sign-in never changes).
  const emails = () => {
    if (!config.emails) throw new ApiError(503, "email_unavailable", "This server can't send email");
    return config.emails;
  };
  route("POST", "/api/me/email/code", async (request, _params, context) => {
    const { user } = signedIn(context);
    return ok(S.EmailCodeSent, await emails().sendCode(user.id, (await body(request, S.EmailCodeRequest)).address));
  });
  route("POST", "/api/me/email/confirm", async (request, _params, context) => {
    const { user } = signedIn(context);
    await emails().confirm(user.id, (await body(request, S.EmailConfirm)).code);
    return meOf(user);
  });

  // Get help: a request to the team, stored once per requestId (201, then 200 for the same one again).
  route("POST", "/api/help", async (request, _params, context) => {
    const { user } = signedIn(context);
    if (!config.help) throw new ApiError(503, "help_unavailable", "Get help is not configured on this server");
    const sent = await config.help.submit(user.id, await body(request, S.HelpRequest), { userAgent: request.headers.get("user-agent") });
    return ok(S.HelpSent, sent, sent.created ? 201 : 200);
  });

  // The team's dashboard: one of /ops/mcp's tools, its arguments from the query (`?days=30`), its answer as is. For a
  // signed-in member of the team, or a request bearing an OPS_READ_TOKEN (checked here only: no other route reads it).
  route("GET", "/api/ops/:tool", async (request, params, context) => {
    const readTokens = config.ops?.readTokens;
    const authorization = request.headers.get("authorization");
    if (!readTokens || authorization === null) {
      teamMember(context);
      return await opsTool(request, params);
    }
    const started = Date.now();
    const reader = readTokens.reader(authorization);
    const log = (status: number) => console.log(JSON.stringify({ type: "ops_read_token", token: reader, route: `/api/ops/${params.tool.slice(0, 40)}`, status, ms: Date.now() - started }));
    if (!reader) { log(401); throw new ApiError(401, "invalid_token", "That token isn't an OPS_READ_TOKEN"); }
    if (!readTokens.take(reader)) {
      log(429);
      return json({ error: { code: "rate_limited", message: `At most ${readTokens.perMinute} requests a minute per token` } }, 429, { "retry-after": String(60 - new Date().getUTCSeconds()) });
    }
    if (READ_TOKEN_EXCLUDED.includes(params.tool)) {
      log(403);
      throw new ApiError(403, "not_for_read_token", `An OPS_READ_TOKEN doesn't open ${params.tool}: sign in as the team`);
    }
    let status = 500;
    try {
      const response = await opsTool(request, params);
      status = response.status;
      return response;
    } catch (error) {
      if (error instanceof ApiError) status = error.status;
      throw error;
    } finally {
      log(status);
    }
  });
  const opsTool = async (request: Request, params: Params) => {
    const tool = getOpsTools().find(entry => entry.name === params.tool);
    if (!tool) throw notFound(`No ${params.tool}`);
    // Preserve identifiers as strings (Discord snowflakes exceed Number's precision). Coerce only when the
    // field's schema rejects text and accepts that primitive, such as days or include_internal.
    const fields = (tool.input as z.ZodObject).shape;
    const args = Object.fromEntries([...new URL(request.url).searchParams].map(([key, value]) => {
      const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (!field || field.safeParse(value).success) return [key, value];
      if (/^-?\d+$/.test(value) && field.safeParse(Number(value)).success) return [key, Number(value)];
      if ((value === "true" || value === "false") && field.safeParse(value === "true").success) return [key, value === "true"];
      return [key, value];
    }));
    const parsed = tool.input.safeParse(args);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw badRequest(`${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`);
    }
    return json(await tool.run(parsed.data));
  };
  route("GET", "/api/guilds", async (_request, _params, context) => {
    const guilds = await managed(signedIn(context));
    const result = [];
    for (const guild of guilds) {
      result.push({
        id: guild.id, name: guild.name, iconUrl: guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png` : null,
        canManage: true, botInstalled: await directory.isInstalled(guild.id),
      });
    }
    return json(result);
  });
  // A server's managers (owner, Administrator, Manage Server) and the bot's owner: that server's settings of the bots
  // installed there, and nothing else of the bot (src/api/guild-access.ts). Rights are asked of Discord on every call.
  const guildAccess = () => {
    if (!config.guildAccess) throw new ApiError(503, "server_settings_unavailable", "Server settings are not configured on this server");
    return config.guildAccess;
  };
  route("GET", "/api/servers/:guild/bots", async (_request, params, context) => ok(S.ServerBots, await guildAccess().bots(signedIn(context), params.guild)));
  route("GET", "/api/servers/:guild/bots/:bot/settings", async (_request, params, context) =>
    ok(S.BotConfig, await guildAccess().settings(signedIn(context), params.guild, params.bot)));
  route("PATCH", "/api/servers/:guild/bots/:bot/settings", async (request, params, context) => {
    const session = signedIn(context);
    return ok(S.BotConfig, await guildAccess().setSettings(session, params.guild, params.bot, await body(request, S.SetBotConfig)));
  });
  // Channel and role settings' pickers: the bot's view of the server, for its owner while in that server, or its managers.
  route("GET", "/api/servers/:guild/bots/:bot/channels", async (_request, params, context) =>
    ok(S.ConfigChannels, await guildAccess().channels(signedIn(context), params.guild, params.bot)));
  route("GET", "/api/servers/:guild/bots/:bot/threads", async (_request, params, context) =>
    ok(S.ConfigThreads, await guildAccess().threads(signedIn(context), params.guild, params.bot)));
  route("GET", "/api/servers/:guild/bots/:bot/roles", async (_request, params, context) =>
    ok(S.ConfigRoles, await guildAccess().roles(signedIn(context), params.guild, params.bot)));
  const picturesOn = () => {
    if (config.pagesEnabled === false) throw new ApiError(404, "pages_off", "Pages are disabled");
    if (!config.pagePictures) throw new ApiError(503, "pictures_off", "Picture upload isn't on yet.");
    return config.pagePictures;
  };
  const pictureScope = (request: Request, params: Params): PictureScope => {
    const preview = new URL(request.url).searchParams.get("preview");
    if (preview !== null && preview !== "true" && preview !== "false") throw badRequest("Choose a valid preview");
    return { bot: params.bot, guild: params.guild, preview: preview === "true" };
  };
  const authorizePictures = async (session: Session, scope: PictureScope) => {
    if (scope.preview) {
      if (await bots.pagePictureGuild(session.user.id, scope.bot) !== scope.guild) throw notFound("Choose the test server");
    } else {
      // Picker membership plus open, unblocked page rights for non-owners.
      await guildAccess().pictureAccess(session, scope.guild, scope.bot);
    }
  };
  route("POST", "/api/servers/:guild/bots/:bot/pictures", async (request, params, context) => {
    const session = signedIn(context);
    const initial = { bot: params.bot, guild: params.guild, preview: new URL(request.url).searchParams.get("preview") === "true" };
    const allowed = await (async () => {
      try {
        const pictures = picturesOn(), scope = pictureScope(request, params);
        await authorizePictures(session, scope);
        return { pictures, scope };
      } catch (error) { logPictureRefusal(initial, session.user.id, error); throw error; }
    })();
    const { pictures, scope } = allowed;
    return json(await pictures.upload(scope, session.user.id, () => readPictureUpload(request), () => authorizePictures(session, scope)));
  });
  route("GET", "/api/servers/:guild/bots/:bot/pictures", async (request, params, context) => {
    const session = signedIn(context), pictures = picturesOn(), scope = pictureScope(request, params);
    await authorizePictures(session, scope);
    return json(await pictures.list(scope));
  });
  route("DELETE", "/api/servers/:guild/bots/:bot/pictures/:id", async (request, params, context) => {
    const session = signedIn(context), pictures = picturesOn(), scope = pictureScope(request, params);
    await authorizePictures(session, scope);
    await pictures.remove(scope, params.id, session.user.id);
    return json({ ok: true });
  });
  route("GET", "/api/servers/:guild/bots/:bot/emojis", async (_request, params, context) =>
    ok(ConfigEmojis, await pageApi().emojis(signedIn(context), params.guild, params.bot)));
  route("GET", "/api/guilds/:guild/channels", async (request, params, context) => {
    const session = signedIn(context);
    // ?bot: as that bot's own Discord app sees them, when it has one.
    const bot = new URL(request.url).searchParams.get("bot");
    if (bot) await bots.worked(session.user.id, bot);
    await managedGuild(session, params.guild);
    return json(await bots.channels(params.guild, bot ?? undefined));
  });

  // Bring-your-own Discord apps: the signed-in user's own applications (tokens go in, never out).
  route("GET", "/api/apps", async (_request, _params, context) => {
    const apps = appsOn();
    return json(await Promise.all((await apps.list(signedIn(context).user.id)).map(record => viewOf(record, apps.interactionsUrl(record.applicationId)))));
  });
  route("POST", "/api/apps/check", async (request, _params, context) => {
    const apps = appsOn(), user = signedIn(context).user.id;
    const found = await setupStep("check", user, async () => apps.inspect(user, (await body(request, S.AppToken)).token));
    return ok(S.AppCheck, checkView(found, apps.interactionsUrl(found.applicationId), !!(await apps.get(user, found.applicationId))));
  });
  // Changes that can rename the app go through Bots: the bot it runs follows its name.
  route("POST", "/api/apps", async (request, _params, context) => {
    const user = signedIn(context).user.id;
    return app(await setupStep("connect", user, async () => bots.connectApp(user, (await body(request, S.AppToken)).token)));
  });
  route("GET", "/api/apps/:app", async (_request, params, context) => app(await appsOn().owned(signedIn(context).user.id, params.app)));
  route("PATCH", "/api/apps/:app", async (request, params, context) => app(await bots.updateApp(signedIn(context).user.id, params.app, await body(request, S.UpdateApp))));
  route("PUT", "/api/apps/:app/token", async (request, params, context) =>
    app(await bots.replaceAppToken(signedIn(context).user.id, params.app, (await body(request, S.AppToken)).token)));
  // Its OAuth2 client secret, for Add to Discord in one Discord screen (checked with Discord; sealed; never sent back).
  /** An own app's setting changed, in the change log of the bot it runs (src/api/bot-changes.ts): never a secret. */
  const appChanged = async <R extends { bot: string | null; applicationId: string }>(user: string, record: R, detail: Record<string, unknown>) => {
    if (record.bot) await bots.changed(record.bot, user, "app_settings", { app: record.applicationId, ...detail });
    return record;
  };
  route("PUT", "/api/apps/:app/client-secret", async (request, params, context) => {
    const user = signedIn(context).user.id;
    const record = await appChanged(user, await appsOn().setClientSecret(user, params.app, (await body(request, S.AppClientSecret)).secret), { clientSecret: "set" });
    if (record.bot) void config.builder?.activityReady(record.applicationId);
    return app(record);
  });
  route("DELETE", "/api/apps/:app/client-secret", async (_request, params, context) => {
    const user = signedIn(context).user.id;
    return app(await appChanged(user, await appsOn().setClientSecret(user, params.app, null), { clientSecret: "removed" }));
  });
  route("POST", "/api/apps/:app/refresh", async (_request, params, context) => {
    const record = await bots.refreshApp(signedIn(context).user.id, params.app);
    if (record.bot) void config.builder?.activityReady(record.applicationId);
    return app(record);
  });
  route("POST", "/api/apps/:app/message-content", async (_request, params, context) => {
    const user = signedIn(context).user.id;
    return app(await appChanged(user, await appsOn().enableMessageContent(user, params.app), { messageContent: "on" }));
  });
  route("POST", "/api/apps/:app/server-members", async (_request, params, context) => {
    const user = signedIn(context).user.id;
    return app(await appChanged(user, await appsOn().enableServerMembers(user, params.app), { serverMembers: "on" }));
  });
  route("GET", "/api/apps/:app/guilds", async (_request, params, context) => json(await appsOn().botGuilds(signedIn(context).user.id, params.app)));
  route("DELETE", "/api/apps/:app", async (_request, params, context) => {
    await bots.removeApp(signedIn(context).user.id, params.app);
    return new Response(null, { status: 204 });
  });

  // Bots.
  route("GET", "/api/bots", async (_request, _params, context) => json(await bots.list(signedIn(context).user.id)));
  // One bot's answers carry its "Made with camelAI" line while paid credits are on (Bots.withMadeWith), so the web app's
  // copy of it keeps the switch after any change.
  // A shared bot's line is its owner's to take off: read from their wallet whoever asks.
  const oneBot = <T extends { id: string; sharing?: { owner: string } }>(user: string, bot: T) => bots.withMadeWith(bot.sharing?.owner ?? user, bot);
  route("POST", "/api/bots", async (request, _params, context) => {
    const user = signedIn(context).user.id;
    return ok(S.Bot, await oneBot(user, await bots.create(user, await body(request, S.CreateBot))), 201);
  });
  route("GET", "/api/bots/:id/webhooks", async (_request, params, context) => ok(S.Webhook.array(), await bots.webhooks.list((await owned(context, params)).bot)));
  // A webhook's change is recorded by its name, never its URL (which holds its token).
  route("POST", "/api/bots/:id/webhooks", async (request, params, context) => {
    const { session, bot } = await owned(context, params);
    const { name } = await body(request, S.NewWebhook);
    const made = await bots.webhooks.create(bot, name);
    await bots.changed(bot, session.user.id, "webhook_added", { name });
    return ok(S.Webhook, made);
  });
  route("POST", "/api/bots/:id/webhooks/:name/rotate", async (_request, params, context) => {
    const { session, bot } = await owned(context, params);
    const rotated = await bots.webhooks.rotate(bot, params.name);
    await bots.changed(bot, session.user.id, "webhook_rotated", { name: params.name });
    return ok(S.Webhook, rotated);
  });
  route("DELETE", "/api/bots/:id/webhooks/:name", async (_request, params, context) => {
    const { session, bot } = await owned(context, params);
    await bots.webhooks.remove(bot, params.name);
    await bots.changed(bot, session.user.id, "webhook_removed", { name: params.name });
    return new Response(null, { status: 204 });
  });
  route("GET", "/api/bots/:id", async (_request, params, context) => {
    const user = signedIn(context).user.id;
    return ok(S.Bot, await oneBot(user, await bots.get(user, params.id)));
  });
  route("PATCH", "/api/bots/:id", async (request, params, context) => {
    const user = signedIn(context).user.id;
    return ok(S.Bot, await oneBot(user, await bots.update(user, params.id, await body(request, S.UpdateBot))));
  });
  // Its "Made with camelAI" line, on or off (paid credits: src/app/made-with-off.ts).
  route("PUT", "/api/bots/:id/made-with", async (request, params, context) => {
    const { shown, expect } = await body(request, S.SetMadeWith);
    return ok(S.Bot, await bots.setMadeWith(signedIn(context).user.id, params.id, shown, expect));
  });
  route("DELETE", "/api/bots/:id", async (_request, params, context) => {
    await bots.remove(signedIn(context).user.id, params.id, "page");
    return new Response(null, { status: 204 });
  });

  // Its profile in its servers on the camel app, and which camel bot's look each server shows, and why (src/discord/server-profiles.ts).
  route("PUT", "/api/bots/:id/safety-limits", async (request, params, context) => {
    const user = signedIn(context).user.id;
    return ok(S.Bot, await oneBot(user, await bots.setSafetyLimits(user, params.id, await body(request, S.SafetyLimitsInput))));
  });
  route("GET", "/api/bots/:id/profile", async (_request, params, context) => ok(S.ServerProfile, await bots.serverProfile(signedIn(context).user.id, params.id)));
  route("PUT", "/api/bots/:id/profile", async (request, params, context) =>
    ok(S.ServerProfile, await bots.saveServerProfile(signedIn(context).user.id, params.id, await body(request, S.UpdateBotProfile))));
  route("DELETE", "/api/bots/:id/profile", async (_request, params, context) => ok(S.ServerProfile, await bots.saveServerProfile(signedIn(context).user.id, params.id, null)));

  route("GET", "/api/bots/:id/config", async (request, params, context) =>
    ok(S.BotConfig, await bots.config(signedIn(context).user.id, params.id, new URL(request.url).searchParams.get("preview") === "true", new URL(request.url).searchParams.get("guild") ?? undefined)));
  route("GET", "/api/bots/:id/config/test-settings", async (_request, params, context) =>
    ok(S.TestSettings, { settings: await bots.testSettings(signedIn(context).user.id, params.id) }));
  route("POST", "/api/bots/:id/config/test-settings", async (request, params, context) =>
    ok(S.BotConfig, await bots.setConfig(signedIn(context).user.id, params.id, await body(request, S.CopyTestSettings))));
  route("GET", "/api/bots/:id/config/preview-targets", async (_request, params, context) =>
    ok(PreviewConfigTargets, await bots.previewConfigTargets(signedIn(context).user.id, params.id)));
  route("PATCH", "/api/bots/:id/config", async (request, params, context) => {
    const session = signedIn(context), url = new URL(request.url);
    const preview = url.searchParams.get("preview") === "true", guild = url.searchParams.get("guild") ?? undefined;
    const patch = await body(request, S.SetBotConfig);
    // A refusal names a server's channel only to an owner in that server (asked of Discord only then).
    const inServer = guild && config.guildAccess ? () => config.guildAccess!.inServer(session, guild) : undefined;
    return ok(S.BotConfig, await bots.setConfig(session.user.id, params.id, patch, preview, guild, inServer));
  });

  const pages = config.guildAccess ? new PageRoutes(bots, config.guildAccess, config.pagePictures, apiState?.pageGuard) : null;
  const pageApi = () => {
    if (config.pagesEnabled === false) throw new ApiError(404, "pages_off", "Pages are disabled");
    if (!pages) throw new ApiError(503, "pages_unavailable", "Pages are not configured on this server");
    return pages;
  };
  // Pages' member pickers, with the settings pickers' rights (GuildAccess.members), on the viewer's page budget: each
  // search is a Discord call on the bot's app. Pages' own: off (404) with them.
  route("GET", "/api/servers/:guild/bots/:bot/members", async (request, params, context) =>
    ok(S.ConfigMembers, await pageApi().members(signedIn(context), params.guild, params.bot, new URL(request.url).searchParams.get("q") ?? "")));
  route("GET", "/api/bots/:id/pages", async (request, params, context) => json(await pageApi().list(signedIn(context), params.id, pageScope(request))));
  route("POST", "/api/bots/:id/pages/data", async (request, params, context) => json(await pageApi().data(signedIn(context), params.id, await body(request, PageDataInput))));
  route("POST", "/api/bots/:id/pages/call", async (request, params, context) => json(await pageApi().call(signedIn(context), params.id, await body(request, PageCallInput))));
  route("GET", "/api/bots/:id/pages/:page", async (request, params, context) => json({ ...await pageApi().tree(signedIn(context), params.id, params.page, pageScope(request), pageKit(request)), ...(config.pageImageHost ? { imageHost: config.pageImageHost } : {}) }));
  const publicPages = async (context: Context, code: string) => {
    const session = signedIn(context);
    const { bot } = await publicLinks().page(code);
    return { session, bot, pages: pageApi() };
  };
  route("GET", "/api/public-bots/:code/dashboard", async (_request, params, context) => {
    const { session, bot, pages } = await publicPages(context, params.code);
    return ok(S.PublicDashboard, await pages.shared(session, bot));
  });
  route("GET", "/api/public-bots/:code/pages", async (request, params, context) => {
    const { session, bot, pages } = await publicPages(context, params.code);
    return json(await pages.list(session, bot, publicPageScope(request)));
  });
  route("GET", "/api/public-bots/:code/pages/:page", async (request, params, context) => {
    const { session, bot, pages } = await publicPages(context, params.code);
    return json({ ...await pages.tree(session, bot, params.page, publicPageScope(request), pageKit(request)), ...(config.pageImageHost ? { imageHost: config.pageImageHost } : {}) });
  });
  route("POST", "/api/public-bots/:code/pages/data", async (request, params, context) => {
    const { session, bot, pages } = await publicPages(context, params.code);
    publicPageScope(request);
    const input = await body(request, PublicPageDataInput);
    refusePublicPreview(input);
    return json(await pages.data(session, bot, { ...input, preview: false, as: undefined }));
  });
  route("POST", "/api/public-bots/:code/pages/call", async (request, params, context) => {
    const { session, bot, pages } = await publicPages(context, params.code);
    publicPageScope(request);
    const input = await body(request, PublicPageCallInput);
    refusePublicPreview(input);
    return json(await pages.call(session, bot, { ...input, preview: false, as: undefined }));
  });
  const imageGuard = new PageGuard(apiState?.imageGuard);
  const activities = config.activity && pages ? new Activities({
    ...(apiState?.activities ? { state: apiState.activities } : {}),
    ...config.activity,
    auth, pages, apps: config.apps, discord: config.discord, clock,
    onSeen: app => { void config.builder?.activityReady(app); },
  }) : null;
  if (activities && pages) {
    pages.setActivityViewers((hash, user, bot) => activities.viewerFromHash(hash, user, bot));
    const pageSession = async (request: Request) => {
      const row = await activities.session(request), guild = activityGuild(row);
      publicPageScope(request);
      for (const given of new URL(request.url).searchParams.getAll("guild")) checkActivityGuild(guild, given);
      return { row, guild, bot: activities.pageBot(row), viewer: activities.viewer(row) };
    };
    route("POST", "/activity/api/session", async request => json(await activities.start(request)));
    route("POST", "/activity/api/app-error", async request => {
      const row = await activities.session(request).catch(() => null);
      await publicLimits.take("app_error", row ? `activity:${row.user_id}` : clientIp(request));
      const report = await bodyLimited(request, S.AppError, TELEMETRY_BODY_BYTES);
      auth.appError(row?.user_id ?? null, report, request, "activity");
      return new Response(null, { status: 204 });
    });
    route("GET", "/activity/api/bots", async request => json(await activities.bots(await activities.session(request))));
    route("POST", "/activity/api/bot", async request => {
      const row = await activities.session(request);
      activityGuild(row);
      return json(await activities.choose(row, (await body(request, ActivityChooseInput)).bot));
    });
    route("GET", "/activity/api/pages", async request => {
      const { row, viewer, bot, guild } = await pageSession(request);
      return json({ pages: await pages.list(viewer, bot, { guild, preview: false }), imageKey: activities.imageKey(row.id) });
    });
    route("GET", "/activity/api/pages/:page", async (request, params) => {
      const query = new URL(request.url).searchParams;
      if (params.page === "img" && query.has("u")) {
        const row = await activities.imageSession(query.get("k"));
        activityGuild(row);
        imageGuard.take("page-images", row.user_id);
        return pageImage(request, config.pageImageHost, fetch, row.user_id);
      }
      const { row, viewer, bot, guild } = await pageSession(request);
      return json({ ...await pages.tree(viewer, bot, params.page, { guild, preview: false }, pageKit(request)),
        ...(config.pageImageHost ? { imageHost: config.pageImageHost } : {}), imageKey: activities.imageKey(row.id) });
    });
    route("POST", "/activity/api/pages/data", async request => {
      const { viewer, bot, guild } = await pageSession(request);
      const input = await body(request, ActivityPageDataInput);
      refusePublicPreview(input);
      checkActivityGuild(guild, input.guild);
      return json(await pages.data(viewer, bot, { ...input, guild, preview: false, as: undefined }));
    });
    route("POST", "/activity/api/pages/call", async request => {
      const { row, viewer, bot, guild } = await pageSession(request);
      const input = await body(request, ActivityPageCallInput);
      refusePublicPreview(input);
      checkActivityGuild(guild, input.guild);
      await activities.checkInstance(row);
      return json(await pages.call(viewer, bot, { ...input, guild, preview: false, as: undefined }));
    });
    // A page's Form pickers (web/src/pages/discord/bot/page/use-page.ts): the web's /api/servers/:guild/bots/:bot/…
    // answers, as the session's viewer, so the same rights (GuildAccess.pickerAccess: the bot's owner in that server, or
    // its admins) and guards hold. The server and bot in the address must be the session's.
    const pickerSession = async (request: Request, params: Params) => {
      const row = await activities.session(request), guild = activityGuild(row), bot = activities.pageBot(row);
      checkActivityGuild(guild, params.guild);
      if (params.bot !== bot) throw badRequest("This Activity shows another bot.");
      return { guild, bot, viewer: activities.viewer(row) };
    };
    route("GET", "/activity/api/servers/:guild/bots/:bot/channels", async (request, params) => {
      const { guild, bot, viewer } = await pickerSession(request, params);
      return ok(S.ConfigChannels, await guildAccess().channels(viewer, guild, bot));
    });
    route("GET", "/activity/api/servers/:guild/bots/:bot/threads", async (request, params) => {
      const { guild, bot, viewer } = await pickerSession(request, params);
      return ok(S.ConfigThreads, await guildAccess().threads(viewer, guild, bot));
    });
    route("GET", "/activity/api/servers/:guild/bots/:bot/roles", async (request, params) => {
      const { guild, bot, viewer } = await pickerSession(request, params);
      return ok(S.ConfigRoles, await guildAccess().roles(viewer, guild, bot));
    });
    route("GET", "/activity/api/servers/:guild/bots/:bot/emojis", async (request, params) => {
      const { guild, bot, viewer } = await pickerSession(request, params);
      return ok(ConfigEmojis, await pages.emojis(viewer, guild, bot));
    });
    route("GET", "/activity/api/servers/:guild/bots/:bot/members", async (request, params) => {
      const { guild, bot, viewer } = await pickerSession(request, params);
      return ok(S.ConfigMembers, await pages.members(viewer, guild, bot, new URL(request.url).searchParams.get("q") ?? ""));
    });
  }
  route("GET", "/api/pages/img", async (request, _params, context) => {
    if (config.pagesEnabled === false) throw notFound("Pages are disabled");
    const session = signedIn(context);
    imageGuard.take("page-images", session.user.id);
    return pageImage(request, config.pageImageHost, fetch, session.user.id);
  });

  // Its secrets (ctx.secrets): names only ever come back; a value goes in and is sealed.
  route("GET", "/api/bots/:id/secrets", async (_request, params, context) => ok(S.BotSecrets, await bots.secrets(signedIn(context).user.id, params.id)));
  route("GET", "/api/bots/:id/secrets/:name/ask", async (_request, params, context) => {
    const person = signedIn(context).user.id;
    return ok(S.SecretAsk, await config.builder?.secretAsk(person, params.id, params.name) ?? { asked: false });
  });
  route("PUT", "/api/bots/:id/secrets/:name", async (request, params, context) => {
    const owner = signedIn(context).user.id;
    const input = await body(request, S.SetBotSecret);
    const saved = await bots.setSecret(owner, params.id, params.name, input.value, input.hosts, input.inBody);
    // camel-builder waiting on it (request_bot_secret) goes on.
    await config.builder?.secretAdded(owner, params.id, saved.name).catch(error => console.error(JSON.stringify({ type: "builder_secret_resume_failed", bot: params.id, error: (error as Error).message })));
    return ok(S.BotSecret, saved);
  });
  route("DELETE", "/api/bots/:id/secrets/:name", async (_request, params, context) => {
    await bots.removeSecret(signedIn(context).user.id, params.id, params.name);
    return new Response(null, { status: 204 });
  });

  route("PUT", "/api/bots/:id/app", async (request, params, context) => {
    const user = signedIn(context).user.id;
    return ok(S.Bot, await oneBot(user, await bots.move(user, params.id, (await body(request, S.SetBotApp)).appId)));
  });

  route("GET", "/api/bots/:id/files", async (_request, params, context) => json(await bots.files((await worked(context, params)).bot)));
  route("GET", "/api/bots/:id/files/*path", async (_request, params, context) => ok(S.FileContent, await bots.readFile((await worked(context, params)).bot, params.path)));

  route("POST", "/api/bots/:id/check", async (_request, params, context) => ok(S.CheckResult, await bots.check((await worked(context, params)).bot)));
  route("POST", "/api/bots/:id/preview", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    const { clientId, ...input } = await body(request, S.PreviewRequest);
    return ok(S.PreviewRun, await bots.preview(session.user, bot, input, clientId ? { clientId } : {}));
  });
  // A voice's preview (Settings → Voice): WAV as camelRun makes it, never cached.
  route("POST", "/api/bots/:id/voice/preview", async (request, params, context) => {
    const { audio, contentType } = await bots.voicePreview(signedIn(context).user.id, params.id, await body(request, S.VoicePreviewRequest), request.signal);
    return new Response(audio, { headers: { "content-type": contentType, "cache-control": "no-store" } });
  });
  route("GET", "/api/bots/:id/preview", async (request, params, context) => {
    const query = new URL(request.url).searchParams;
    const after = Number(query.get("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw badRequest("after: a rev, from 0");
    return ok(S.PreviewRuns, await bots.previewRuns(signedIn(context).user.id, params.id, after, query.get("wait") ? { waitMs: PREVIEW_WAIT_MS, signal: request.signal } : {}));
  });
  route("POST", "/api/bots/:id/preview/files", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    const name = decodeFileNameHeader(request);
    const seconds = request.headers.get("x-voice-seconds");
    const data = await readBodyBytes(request, PREVIEW_FILE_LIMITS.bytes, "file_too_large");
    return ok(S.PreviewFile, await bots.uploadPreviewFile(session.user.id, bot, {
      name, contentType: request.headers.get("content-type") ?? undefined, data,
      ...(seconds ? { voiceSeconds: Number(seconds) } : {}),
    }), 201);
  });
  route("GET", "/api/bots/:id/preview/data", async (_request, params, context) => ok(S.PreviewTables, await bots.previewData(signedIn(context).user.id, params.id)));
  route("POST", "/api/bots/:id/preview/data", async (request, params, context) =>
    ok(S.PreviewQueryResult, await bots.previewData(signedIn(context).user.id, params.id, (await body(request, S.PreviewQuery)).sql)));
  route("GET", "/api/bots/:id/preview/schedules", async (_request, params, context) => ok(S.PreviewSchedule.array(), await bots.previewSchedules(signedIn(context).user.id, params.id)));
  route("DELETE", "/api/bots/:id/preview", async (_request, params, context) => {
    await bots.resetPreview(signedIn(context).user.id, params.id);
    return new Response(null, { status: 204 });
  });
  // Which server the test channel copies (docs/test-server-copy.md), and the servers the person could pick: those they
  // manage, as Discord says now.
  route("GET", "/api/bots/:id/preview/server", async (_request, params, context) => {
    const copies = serverCopies();
    const { session, bot } = await worked(context, params);
    const [source, guilds] = await Promise.all([copies.source(session.user.id, bot), managed(session).catch(() => null)]);
    return ok(S.PreviewServer, previewServer(source, guilds === null ? [] : await copies.choices(session.user.id, bot, guilds.map(({ id, name, icon }) => ({ id, name, icon })))));
  });
  route("PUT", "/api/bots/:id/preview/server", async (request, params, context) => {
    const copies = serverCopies();
    const { session, bot } = await worked(context, params);
    const { guild } = await body(request, S.SetPreviewServer);
    const guilds = (await managed(session)).map(({ id, name, icon }) => ({ id, name, icon }));
    if (guild !== null && !guilds.some(entry => entry.id === guild)) throw new ApiError(403, "not_a_manager", "You need Manage Server or Administrator in that server");
    const choices = await copies.choices(session.user.id, bot, guilds);
    const choice = guild === null ? null : choices.find(entry => entry.guild === guild);
    if (guild !== null && !choice?.ready) {
      // Not there yet: Discord's screen that adds it, to open before picking it again.
      return json({ error: { code: "not_added", message: `The bot's Discord app isn't in ${choice?.name ?? "that server"} yet. Add it there first.`, ...(choice?.addUrl ? { addUrl: choice.addUrl } : {}) } }, 409);
    }
    const source = await copies.choose(session.user.id, bot, guild);
    config.testServers?.add(guild === null ? "picker_made_up" : "picker_server", { owner: session.user.id, bot, actor: "" });
    return ok(S.PreviewServer, previewServer(source, choices));
  });
  route("POST", "/api/bots/:id/preview/server/events", async (request, params, context) => {
    const { session: { user }, bot } = await worked(context, params);
    const { kind } = await body(request, S.PreviewServerEvent);
    if (!testServerEvents.take(user.id)) {
      limitHit("test_server_events", bot, user.id, TEST_SERVER_EVENTS_PER_MINUTE);
      throw new ApiError(429, "rate_limited", "Too many at once. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    }
    config.testServers?.add(kind, { owner: user.id, bot, actor: "" });
    return new Response(null, { status: 204 });
  });

  route("GET", "/api/bots/:id/versions", async (_request, params, context) => json(await bots.listVersions((await worked(context, params)).bot)));
  route("POST", "/api/bots/:id/release", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    if (config.builder && await config.builder.managerBusy(bot)) {
      throw new ApiError(409, "manager_busy", "This bot's manager agent is working on a change. Publish once it has answered.");
    }
    const { version, label } = await body(request, S.Release);
    return ok(S.Version, await bots.release(bot, version, session.user.id, undefined, label));
  });
  route("PATCH", "/api/bots/:id/versions/:version", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    return ok(S.Version, await bots.labelVersion(bot, versionOf(params), (await body(request, S.VersionLabel)).label, session.user.id));
  });
  route("GET", "/api/bots/:id/versions/:version/files", async (_request, params, context) =>
    json(await bots.versionFiles((await worked(context, params)).bot, versionOf(params))));
  route("GET", "/api/bots/:id/versions/:version/files/*path", async (_request, params, context) =>
    ok(S.FileContent, await bots.readVersionFile((await worked(context, params)).bot, versionOf(params), params.path)));
  route("GET", "/api/bots/:id/versions/:version/download", async (_request, params, context) => {
    const { filename, zip } = await bots.versionArchive((await worked(context, params)).bot, versionOf(params));
    return new Response(new Uint8Array(zip), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${filename}"`, "cache-control": "no-store" } });
  });
  route("POST", "/api/bots/:id/versions/:version/rollback", async (_request, params, context) => {
    const { session, bot } = await worked(context, params);
    // A rollback writes the draft too: not while a shared bot's manager agent works on a brief (src/api/bot-managers.ts).
    if (config.builder && await config.builder.managerBusy(bot)) {
      throw new ApiError(409, "manager_busy", "This bot's manager agent is working on a change. Roll back once it has answered.");
    }
    return ok(S.Version, await bots.rollback(bot, versionOf(params), session.user.id));
  });
  route("POST", "/api/bots/:id/draft/reset", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    if (config.builder && await config.builder.managerBusy(bot)) {
      throw new ApiError(409, "manager_busy", "This bot's manager agent is working on a change. Reset the draft once it has answered.");
    }
    const { target } = await body(request, S.ResetDraft);
    return ok(S.DraftReset, await bots.resetDraft(bot, { ...(target !== undefined ? { target } : {}), user: session.user.id }));
  });
  route("GET", "/api/bots/:id/diff", async (request, params, context) => {
    const { bot } = await worked(context, params);
    const query = new URL(request.url).searchParams;
    const from = query.get("from") ?? undefined;
    const to = query.get("to") ?? undefined;
    const path = query.get("path") ?? undefined;
    const statParam = query.get("statOnly");
    const statOnly = statParam === null ? undefined : (statParam === "1" || statParam === "true");
    const maxBytesParam = query.get("maxBytes");
    let maxBytes: number | undefined;
    if (maxBytesParam !== null) {
      maxBytes = Number(maxBytesParam);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw badRequest("maxBytes: a positive integer");
    }
    return ok(S.BotDiff, await bots.diffDraft(bot, {
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(path ? { path } : {}),
      ...(statOnly !== undefined ? { statOnly } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }));
  });

  route("GET", "/api/bots/:id/install", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    const query = new URL(request.url).searchParams;
    const picked = query.get("guildId") ?? undefined;
    if (picked !== undefined && !/^\d{15,21}$/.test(picked)) throw new ApiError(400, "invalid_request", "guildId: a Discord id");
    const testSettings = query.getAll("testSettings");
    const keys = testSettings[0]?.split(",");
    if (keys && (testSettings.length !== 1 || keys.length > 20 || new Set(keys).size !== keys.length || keys.some(key => !ConfigKeySchema.safeParse(key).success))) {
      throw badRequest("testSettings must be one comma-separated list of 1 to 20 distinct, valid setting keys");
    }
    return ok(S.InstallLink, { url: await installLink(session.user.id, bot, picked, undefined, false, "web", keys) });
  });
  route("GET", "/api/bots/:id/next-steps", async (_request, params, context) => ok(S.NextSteps, await bots.nextSteps((await worked(context, params)).bot)));
  route("GET", "/api/bots/:id/reach", async (_request, params, context) => ok(S.BotReach, await bots.reach(signedIn(context).user.id, params.id)));
  route("GET", "/api/bots/:id/changes", async (_request, params, context) => ok(S.BotChanges, await bots.changes((await worked(context, params)).bot)));
  route("GET", "/api/bots/:id/history", async (request, params, context) =>
    ok(S.BotHistory, await bots.history(signedIn(context).user.id, params.id, new URL(request.url).searchParams.get("cursor") ?? undefined)));

  // Shared bots (src/api/sharing.ts): its owner shares it and invites people with a link; they and its owner keep their
  // own camel-builder chats, and its manager agent writes its code (src/api/bot-managers.ts).
  const sharing = () => builder().sharing;
  route("GET", "/api/bots/:id/transfer/check", async (request, params, context) => {
    const user = signedIn(context).user.id;
    return ok(S.TransferCheck, await sharing().transfers.check(user, params.id, new URL(request.url).searchParams.get("to")));
  });
  route("POST", "/api/bots/:id/transfer", async (request, params, context) => {
    const user = signedIn(context).user.id;
    const { to, confirm } = await body(request, S.SendTransfer,
      issue => issue.path[0] === "confirm" ? new ApiError(400, "confirm_mismatch", "Type the confirmation to send this transfer.") : undefined);
    return ok(S.SentTransfer, { transfer: await sharing().transfers.send(user, params.id, to, confirm) });
  });
  route("DELETE", "/api/bots/:id/transfer", async (_request, params, context) => {
    await sharing().transfers.cancel(signedIn(context).user.id, params.id);
    return new Response(null, { status: 204 });
  });
  route("POST", "/api/bots/:id/transfer/accept", async (request, params, context) => {
    const user = signedIn(context).user.id;
    const { id } = await body(request, S.AnswerTransfer);
    await sharing().transfers.respond(user, params.id, id, true);
    return ok(S.AcceptedTransfer, { bot: await oneBot(user, await bots.get(user, params.id)) });
  });
  route("POST", "/api/bots/:id/transfer/decline", async (request, params, context) => {
    const user = signedIn(context).user.id;
    const { id } = await body(request, S.AnswerTransfer);
    await sharing().transfers.respond(user, params.id, id, false);
    return new Response(null, { status: 204 });
  });
  route("GET", "/api/bots/:id/sharing", async (_request, params, context) => ok(S.BotSharing, await sharing().view(signedIn(context).user.id, params.id)));
  route("PUT", "/api/bots/:id/sharing", async (_request, params, context) => ok(S.BotSharing, await sharing().share(signedIn(context).user.id, params.id)));
  route("DELETE", "/api/bots/:id/sharing", async (_request, params, context) => ok(S.BotSharing, await sharing().unshare(signedIn(context).user.id, params.id)));
  route("GET", "/api/bots/:id/editor-invite-card", async (request, params, context) =>
    ok(S.EditorInviteCard, await builder().editorInviteCard(signedIn(context).user.id, params.id, new URL(request.url).searchParams.get("card") ?? "")));
  route("POST", "/api/bots/:id/invites", async (request, params, context) =>
    ok(S.BotInvite, await sharing().invite(signedIn(context).user.id, params.id, await body(request, S.BotInviteInput)), 201));
  route("DELETE", "/api/bots/:id/invites/:invite", async (_request, params, context) => ok(S.BotSharing, await sharing().cancelInvite(signedIn(context).user.id, params.id, params.invite)));
  route("DELETE", "/api/bots/:id/collaborators/:user", async (_request, params, context) => {
    await sharing().remove(signedIn(context).user.id, params.id, params.user);
    return new Response(null, { status: 204 });
  });
  route("GET", "/api/bots/:id/activity", async (_request, params, context) => {
    await sharing().access(signedIn(context).user.id, params.id);
    return ok(S.BotActivity, await builder().managers.activity(params.id));
  });
  route("GET", "/api/bot-invites/:token", async (_request, params, context) => ok(S.BotInvitation, await sharing().invitation(params.token, signedIn(context).user.id)));
  route("POST", "/api/bot-invites/:token/join", async (_request, params, context) => {
    const session = signedIn(context);
    await auth.refreshUsername(session);
    return ok(S.BotSharing, await sharing().join(session.user.id, params.token));
  });
  route("POST", "/api/bots/:id/bindings", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    const input = await body(request, S.CreateBinding);
    const { guildId } = input;
    const channelId = "channelId" in input ? input.channelId : ALL_CHANNELS;
    // Every channel too: only someone who manages the server (as for any channel here).
    await managedGuild(session, guildId);
    const added = await bots.bind(bot, guildId, channelId, { by: session.user.id });
    // camel-builder's request_install sends a bot Discord's one screen can't take here: its card settles with this.
    const resumed = await config.builder?.pickedHere(session.user.id, bot, guildId, channelId).catch(error => {
      console.error(JSON.stringify({ type: "install_failed", stage: "request_answer", bot, error: (error as Error).message }));
      return false;
    }) ?? false;
    // Its hello, at its first go-live: camel-builder offers it where its call goes on; else the success screen.
    await config.firstUsers?.offer(session.user.id, bot, resumed ? "builder" : "elsewhere", "web").catch(error =>
      console.error(JSON.stringify({ type: "hello_offer_failed", bot, error: (error as Error).message })));
    return ok(S.Bot, await oneBot(session.user.id, added), 201);
  });
  route("GET", "/api/bots/:id/hello", async (_request, params, context) => {
    const { session, bot } = await worked(context, params);
    const offer = await config.firstUsers?.webOffer(session.user.id, bot).catch(error => {
      if (error instanceof ApiError) return null;
      throw error;
    });
    return ok(S.Hello, { offer: offer ? { text: offer.text, guild: offer.guild, channel: offer.channel } : null });
  });
  route("POST", "/api/bots/:id/hello", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    const { action } = await body(request, S.HelloEvent);
    if (!config.firstUsers) throw new ApiError(503, "hello_unavailable", "A bot's hello can't be posted from this server");
    if (action !== "post") {
      await config.firstUsers.record(session.user.id, bot, action);
      return ok(S.HelloResult, { url: null });
    }
    // Only an open offer: none for the control arm, bots live before the test, or one copied or dismissed.
    const posted = await config.firstUsers.postOffer(session.user.id, bot);
    if ("closed" in posted) throw new ApiError(409, "no_offer", posted.closed);
    if ("refused" in posted) throw new ApiError(409, "cannot_post", posted.refused);
    return ok(S.HelloResult, { url: posted.posted.url });
  });
  // `channel` "all": out of every channel of the server, where it hears all of them.
  route("DELETE", "/api/bots/:id/bindings/:guild/:channel", async (_request, params, context) => {
    const { session, bot } = await worked(context, params);
    await bots.unbind(bot, params.guild, params.channel, session.user.id);
    return new Response(null, { status: 204 });
  });

  route("GET", "/api/bots/:id/events", async (request, params, context) => {
    const query = new URL(request.url).searchParams;
    return ok(S.EventPage, await bots.events((await worked(context, params)).bot, query.get("cursor") ?? undefined, { hideIgnored: query.get("ignored") === "hide" }));
  });
  route("GET", "/api/bots/:id/logs", async (request, params, context) =>
    ok(S.LogPage, await bots.logs((await worked(context, params)).bot, new URL(request.url).searchParams.get("cursor") ?? undefined)));
  route("GET", "/api/bots/:id/live", async (request, params, context) => {
    const { session, bot } = await worked(context, params);
    return live(request, session.user.id, bot);
  });
  route("GET", "/api/bots/:id/export", async (_request, params, context) => {
    const { bot } = await owned(context, params);
    const exported = await bots.exportData(bot);
    // A bot with per-server storage: a zip of shared.sqlite and servers/<guild>.sqlite (or .sql on pure Workers).
    const ext = exported.zip ? "zip" : exported.sql ? "sql" : "sqlite";
    const contentType = exported.zip
      ? "application/zip"
      : exported.sql
        ? "application/sql; charset=utf-8"
        : "application/vnd.sqlite3";
    return new Response(exported.data, {
      headers: { "content-type": contentType, "content-disposition": `attachment; filename="${bot}.${ext}"`, "cache-control": "no-store" },
    });
  });

  // A person's dictation, for anyone signed in: the platform pays. Neither its audio nor its words are kept or logged.
  route("POST", "/api/dictation", async (request, _params, context) => {
    const user = signedIn(context).user.id;
    if (!config.dictate) throw new ApiError(503, "dictation_unavailable", "Dictation isn't set up on this server");
    if (!dictations.take(user)) {
      throw new ApiError(429, "rate_limited", "Too many dictation requests at once. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    }
    const audio = await readBodyBytes(request, DICTATION_LIMITS.bytes);
    if (!audio.byteLength) throw badRequest("The recording is empty");
    const started = Date.now();
    try {
      const { text, seconds } = await config.dictate(audio, request.signal);
      console.log(JSON.stringify({ type: "dictation", user, bytes: audio.byteLength, seconds, ms: Date.now() - started }));
      return ok(S.Dictation, { text });
    } catch (error) {
      const { status, code } = error as { status?: number; code?: string };
      console.error(JSON.stringify({ type: "dictation_failed", user, bytes: audio.byteLength, status, code, ms: Date.now() - started }));
      throw new ApiError(502, "dictation_failed", "The recording couldn't be written down. Try again.");
    }
  });
  // camel-builder: one chat per user, about all their bots.
  route("GET", "/api/builder", async (_request, _params, context) => ok(S.BuilderState, await builder().state(signedIn(context).user.id)));
  route("GET", "/api/builder/budget", async (_request, _params, context) => ok(S.BuilderBudget, await builder().budget(signedIn(context).user.id, true)));
  route("POST", "/api/builder/session", async (_request, _params, context) => ok(S.BuilderSession, await builder().session(signedIn(context).user.id)));
  route("POST", "/api/autocomplete-session", async (request, _params, context) => {
    const user = signedIn(context).user.id;
    if (!autocompleteSessions.take(user)) {
      throw new ApiError(429, "rate_limited", "Too many autocomplete session requests. Try again in a minute.", undefined, ClientLimit.retryAfter(clock()));
    }
    if (!config.autocomplete) return ok(S.AutocompleteSession, { enabled: false as const });
    const session = await createAutocompleteBrowserSession(config.autocomplete, user, request.headers.get("origin"));
    return ok(S.AutocompleteSession, session);
  });
  route("POST", "/api/builder/files", async (request, _params, context) => {
    const user = signedIn(context).user.id;
    const name = decodeFileNameHeader(request);
    const data = await readBodyBytes(request, PICTURE_LIMITS.fileBytes, "file_too_large");
    return ok(S.BuilderFile, await builder().uploadFile(user, {
      name, contentType: request.headers.get("content-type") ?? undefined, data,
    }), 201);
  });
  route("GET", "/api/builder/briefs/:brief", async (_request, params, context) => {
    const state = await builder().managers.state(signedIn(context).user.id, params.brief);
    if (!state) throw notFound("No such brief");
    return ok(S.ManagerBriefState, state);
  });
  // Managers are shared top-level agents: stop the requester's one brief, never the manager's whole queue.
  route("POST", "/api/builder/briefs/:brief/stop", async (_request, params, context) => {
    if (!await builder().managers.stop(signedIn(context).user.id, params.brief)) throw notFound("No such brief");
    return new Response(null, { status: 204 });
  });
  // A client secret camel-builder asked for (request_client_secret): its card or page sends it here, never to camelRun.
  route("GET", "/api/builder/secret-requests/:request", async (_request, params, context) => ok(S.SecretRequest, await builder().secretRequest(signedIn(context).user.id, params.request)));
  route("POST", "/api/builder/secret-requests/:request", async (request, params, context) => {
    const { secret } = await body(request, S.AppClientSecret);
    const { app: record, answered } = await builder().submitSecret(signedIn(context).user.id, params.request, secret);
    return ok(S.SecretAdded, { app: await viewOf(record, appsOn().interactionsUrl(record.applicationId)), answered });
  });
  // A bot token camel-builder asked for (request_bot_token): the card in its chat sends it here, never to camelRun.
  route("GET", "/api/builder/token-requests/:request", async (_request, params, context) => ok(S.TokenRequest, await builder().tokenRequest(signedIn(context).user.id, params.request)));
  route("POST", "/api/builder/token-requests/:request", async (request, params, context) => {
    const owner = signedIn(context).user.id;
    const { token } = await body(request, S.AppToken);
    const { app: record, answered } = await builder().submitToken(owner, params.request, token);
    return ok(S.TokenAdded, { app: await viewOf(record, appsOn().interactionsUrl(record.applicationId)), answered });
  });

  /** SSE: each new event (`event: event`) and log (`event: log`) as it is recorded, by polling the tables. */
  async function live(request: Request, userId: string, bot: string) {
    const started = clock();
    // Prune any stale stream slots whose max lifetime elapsed and enforce per-user concurrency cap.
    const existing = (liveStreams.get(userId) ?? []).filter(entry => entry.expiresAt > started);
    if (existing.length >= liveMaxPerUser) {
      liveStreams.set(userId, existing);
      throw new ApiError(429, "too_many_live_streams", "Too many live streams open; close another tab and try again");
    }
    const slotToken = Symbol("live");
    existing.push({ token: slotToken, expiresAt: started + liveMaxMs });
    liveStreams.set(userId, existing);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let released = false;
    let onAbort: (() => void) | undefined;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      if (onAbort) request.signal.removeEventListener("abort", onAbort);
      const current = liveStreams.get(userId);
      if (!current) return;
      const now = clock();
      const kept = current.filter(entry => entry.token !== slotToken && entry.expiresAt > now);
      if (kept.length) liveStreams.set(userId, kept);
      else liveStreams.delete(userId);
    };

    let eventId: string;
    let logId: string;
    try {
      ({ event: eventId, log: logId } = await bots.latestIds(bot));
    } catch (error) {
      releaseSlot();
      throw error;
    }

    const encoder = new TextEncoder();
    let lastAccessCheck = started;
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const closeStream = () => {
          if (closed) return;
          closed = true;
          releaseSlot();
          try { controller.close(); } catch { /* stream already closed or errored */ }
        };
        onAbort = closeStream;
        if (request.signal.aborted) {
          closeStream();
          return;
        }
        request.signal.addEventListener("abort", closeStream, { once: true });
        controller.enqueue(encoder.encode(": live\n\n"));
        const tick = async () => {
          const now = clock();
          if (closed || request.signal.aborted || now - started > liveMaxMs) return closeStream();
          try {
            // Re-check session validity (ban / sign-out) and bot access (revoked sharing / transfer / delete) periodically.
            if (now - lastAccessCheck >= liveAccessCheckMs) {
              lastAccessCheck = now;
              const currentSession = await auth.session(request);
              if (!currentSession || currentSession.user.id !== userId) return closeStream();
              try {
                await bots.worked(userId, bot);
              } catch (error) {
                if (error instanceof ApiError) return closeStream();
                throw error;
              }
            }
            if (closed || request.signal.aborted) return closeStream();
            const { events, logs } = await bots.after(bot, eventId, logId);
            if (closed || request.signal.aborted) return closeStream();
            for (const item of events) controller.enqueue(encoder.encode(`id: e${item.id}\nevent: event\ndata: ${JSON.stringify(item)}\n\n`));
            for (const item of logs) controller.enqueue(encoder.encode(`id: l${item.id}\nevent: log\ndata: ${JSON.stringify(item)}\n\n`));
            if (events.length) eventId = events.at(-1)!.id;
            if (logs.length) logId = logs.at(-1)!.id;
            if (!events.length && !logs.length) controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch (error) {
            if (!closed) {
              closed = true;
              releaseSlot();
              try { controller.error(error); } catch { /* already closed */ }
            }
            return;
          }
          if (!closed && !request.signal.aborted) {
            timer = setTimeout(() => void tick(), livePollMs);
          } else {
            closeStream();
          }
        };
        timer = setTimeout(() => void tick(), livePollMs);
      },
      cancel() {
        closed = true;
        releaseSlot();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
  }

  const match = matcher(routes);
  const mutation = (method: string) => method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

  const handleRequest = async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const path = url.pathname;
    // First-party telemetry endpoints are separate from the public product API.
    if (path === "/journey/config") return json({ enabled: !!config.journey }, 200, { "cache-control": "no-store" });
    if (path === "/journey/capture" || path === "/journey/conversions") {
      if (!config.journey) return json({ error: "journey_off" }, 404, { "cache-control": "no-store" });
      try {
        return path === "/journey/conversions" ? await config.journey.export(request)
          : await config.journey.capture(request, (await auth.session(request))?.user.id ?? null);
      } catch {
        return json({ error: "journey_request_failed" }, 400, { "cache-control": "no-store" });
      }
    }
    try {
      // The builder's tools: camelRun v2 calls them with its identity tokens, which serveTools checks.
      if (path === BUILDER_V2_TOOLS_PATH) return await builder().toolServerV2(request);
      if (path === BUILDER_V2_MANAGER_TOOLS_PATH) return await builder().managerToolServerV2(request);
      // The MCP endpoint and its OAuth server, with their own checks (bearer tokens; the pages' same-origin forms).
      if (getMcp && path === "/mcp") return await changesVia("mcp", () => getMcp()(request));
      // createMcp gives the OAuth server its first-bot box (oauth.firstBuild), so the consent page needs it made first:
      // an isolate's first request can be the consent page, before any /mcp.
      if (getMcp && path === "/oauth/authorize") getMcp();
      const oauthAnswer = config.mcp && await config.mcp.oauth.handle(request);
      if (oauthAnswer) return oauthAnswer;
      // The app directory's domain check: a public token, answered as plain text.
      if (path === "/.well-known/openai-apps-challenge" && request.method === "GET") {
        return OPENAI_APPS_CHALLENGE ? new Response(OPENAI_APPS_CHALLENGE, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }) : new Response("not found", { status: 404 });
      }
      // A bot's profile picture (or the picture uploaded for it in Camel), public as it is on Discord: by its hash, so
      // cached for good.
      const picture = request.method === "GET" && PICTURE_PATH.exec(path);
      if (picture) {
        const found = await bots.pictureFile(picture[1]!, picture[2]!);
        if (!found) return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
        return new Response(new Uint8Array(found.bytes), { headers: { "content-type": found.type, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
      }
      // /bots/:id/add is a page's address, which this answers with a redirect (the app's other pages are the web's).
      // So are /add, and /new with an idea or a source (without, /new is the web's create flow).
      // A page with no prompt/source normally belongs to the web app. Eligible template links start here;
      // a control assignment lands on that same create page without a redirect loop or a second row.
      if (request.method === "GET" && path === "/new" && !url.searchParams.has("prompt") && !url.searchParams.has("ref")) {
        const starts = config.templateStarts, link = starts?.link(url.searchParams);
        if (starts && link) {
          const session = await auth.session(request);
          if (!session) return signin(request, startPath(url.searchParams));
          const arm = starts.arm(session.user.id);
          if (arm === "template") return redirect(await templateLocation(session.user.id, startPath(url.searchParams)));
          if (arm === "control") await starts.land(session.user.id, link.slug, link.picks);
          return null;
        }
      }
      let pagePath = path;
      try { pagePath = decodeURIComponent(path); }
      catch {
        // Do not hand malformed public pages to the web server's path decoder, including encoded /b/ aliases.
        if (/^\/(?:b|%62)(?:\/|%2f)/i.test(path)) throw notFound();
      }
      const publicPage = /^\/b\/([^/]+)(?:\/(terms|privacy|dashboard))?\/?$/.exec(pagePath);
      const publicRoute = /^\/b\//.test(path) || /^\/api\/public-bots(?:\/|$)/.test(path) || /^\/api\/bots\/[^/]+\/public-(?:link|servers|texts)(?:\/|$)/.test(path);
      if (publicPage && (request.method === "GET" || (publicPage[2] && request.method === "HEAD"))) {
        if (publicPage[2] === "dashboard") return request.method === "GET" && isDiscordPreview(request.headers.get("user-agent")) ? await publicPreview(publicPage[1]!).catch(() => null) : null;
        const kind = publicPage[2] as PublicTextKind | undefined;
        // Readers always get the web app, including dead policy links. Failed previews do too.
        if (kind) return request.method === "GET" && isDiscordPreview(request.headers.get("user-agent")) ? await publicPreview(publicPage[1]!, kind).catch(() => null) : null;
        publicLinks().check();
        if (isDiscordPreview(request.headers.get("user-agent"))) return await publicPreview(publicPage[1]!, kind);
        return null;
      }
      // The code-scoped dashboard and page routes check sign-in before resolving even the public-links service.
      if (publicRoute && !/^\/api\/public-bots\/[^/]+\/(?:dashboard$|pages(?:\/|$))/.test(path)) publicLinks();
      const activityRoute = /^\/activity\/api(?:\/|$)/.test(path);
      if (activityRoute && (config.pagesEnabled === false || !activities)) {
        const error = config.pagesEnabled === false ? new ApiError(404, "pages_off", "Pages are disabled")
          : new ApiError(503, "activity_unavailable", "Activities are not configured on this server");
        if (path === "/activity/api/session" && request.method === "POST") console.log(JSON.stringify({ type: "activity_session_failed", app: null, stage: "app", reason: error.code }));
        throw error;
      }
      const isApi = activityRoute || publicRoute || path.startsWith("/api/") || path.startsWith("/auth/") || /^\/bots\/[^/]+\/add$/.test(path) || path === "/add"
        || (path === "/new" && (url.searchParams.has("prompt") || url.searchParams.has("ref")));
      if (!isApi) return null;
      // A tip's Stop these form (TIPS_STOP_PATH) is from an email, signed by its token; the held sign-in's form and the
      // install's channel picker, pages' own, check where they came from in their routes.
      // /activity/api reads no cookie: its requests carry an OAuth code, a bearer or nothing, so there's no ambient
      // credential for another site to ride, and the cookie CSRF check doesn't apply.
      if (!activityRoute && mutation(request.method) && path !== TIPS_STOP_PATH && path !== FINISH_SIGNIN_PATH && path !== INSTALL_PICK_PATH) {
        const from = request.headers.get("origin");
        if (!request.headers.get("x-requested-with") || (from !== null && !origins.has(from))) throw new ApiError(403, "csrf", "Cross-site request refused");
      }
      const handle = async () => {
        const context: Context = { session: activityRoute ? null : await auth.session(request) };
        // camel-builder's chat: @camelai/run's agent handler, which checks the session itself.
        if (path === CHAT_PATH || path.startsWith(CHAT_PATH + "/")) return await builder().handleChat(request, context.session?.user.id);
        const found = match(request.method, path);
        if (!found) throw notFound();
        if ("allowed" in found) return json({ error: { code: "method_not_allowed", message: `Use ${found.allowed.join(" or ")}` } }, 405, { allow: found.allowed.join(", ") });
        return await found.route.handler(request, found.params, context);
      };
      // A read is asked again when the database connection failed (a failover, a restart): the API's GETs change
      // nothing, except public-link's idempotent own-app insert, and an Activity GET deleting its own session (an ended
      // instance, a revoked Discord token), which is idempotent too. /auth/ and the add pages' GETs are not reads (an
      // OAuth code works once). What its routes change on a bot is recorded as made on the web (src/api/bot-changes.ts).
      return await changesVia("web", () => request.method === "GET" && (activityRoute || path.startsWith("/api/")) ? retrying(handle) : handle());
    } catch (error) {
      if (error instanceof ApiError) return errorResponse(error);
      if (error instanceof AppError || error instanceof ProfileError) return errorResponse(new ApiError(error.status, error.code, error.message));
      // The database can't be reached: a 503 to ask again shortly (the web app does), not a 500.
      if (connectionLost(error)) {
        console.error(JSON.stringify({ type: "api_database_unavailable", method: request.method, path: routeOf(path), error: (error as Error).message }));
        return errorResponse(new ApiError(503, "database_unavailable", "camel bots can't reach its database right now. Try again in a few seconds.", undefined, DATABASE_RETRY_AFTER_S));
      }
      console.error(JSON.stringify({ type: "api_error", method: request.method, path: routeOf(path), error: (error as Error).message }));
      return errorResponse(new ApiError(500, "internal", "Something went wrong"));
    }
  };

  return async request => {
    const respond = async () => {
      const response = await handleRequest(request);
      return response ? migrateSessionCookie(request, response, auth) : null;
    };
    const tool = request.method === "GET" && /^\/api\/ops\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
    if (!tool) return respond();
    // Include session lookup and database retries, and emit the final HTTP status once per request.
    const started = Date.now();
    let status = 500;
    try {
      const response = await respond();
      status = response?.status ?? 404;
      return response;
    } finally {
      console.log(JSON.stringify({ type: "ops_tool", tool: tool.slice(0, 40), status, ms: Date.now() - started }));
    }
  };
}

/** The routes, for openapi.json (scripts/openapi.ts): method, path, request and response schemas. */
const PictureUpload = z.object({ id: z.string(), width: z.number(), height: z.number(), url: z.string() }).meta({ id: "PictureUpload" });
const PictureList = z.object({ pictures: PictureUpload.extend({ bytes: z.number(), at: z.string() }).array(), used: z.number(), max: z.number() }).meta({ id: "PictureList" });
export const API_ROUTES: Array<{ method: string; path: string; summary: string; body?: z.ZodType; response?: z.ZodType; status?: number; query?: Record<string, string>; requiredQuery?: string[]; produces?: string | string[] }> = [
  { method: "POST", path: "/api/servers/{guildId}/bots/{botId}/pictures", summary: "Upload a raw PNG, JPEG, WebP or GIF, at most 10 MB; redrawn and checked before storage. Live rights as for roles: owner or editor in that server, or server manager. 503 pictures_off without a bucket; uploads fail closed when image moderation is unavailable", query: { preview: "true for the owner's or editor's selected test server" }, response: PictureUpload },
  { method: "GET", path: "/api/servers/{guildId}/bots/{botId}/pictures", summary: "This server's pictures and quota use, newest first, with fresh 10-minute private links; previews count and list only their own test server. The same rights as uploading", query: { preview: "true for the selected test server" }, response: PictureList },
  { method: "DELETE", path: "/api/servers/{guildId}/bots/{botId}/pictures/{id}", summary: "Remove a picture and delete its stored object immediately; posted Discord copies remain. The same rights as uploading", query: { preview: "true for the selected test server" }, response: S.Ok },
  { method: "GET", path: "/api/creators/me", summary: "Creator eligibility, application, limits, growth and 10 newest videos", response: S.CreatorMe },
  { method: "GET", path: "/api/creators/code", summary: "Check a creator code while typing; 30 a minute per user", query: { code: "The creator code to check; trimmed and upper-cased" }, response: S.CreatorCodeCheck },
  { method: "POST", path: "/api/creators/apply", summary: "Apply for a creator account or edit a pending application; 10 attempts per user per minute", body: S.ApplyCreator, response: S.CreatorMe },
  { method: "DELETE", path: "/api/creators/apply", summary: "Withdraw a pending creator application", response: S.CreatorMe },
  { method: "POST", path: "/api/creators/videos", summary: "Submit a new creator video for team review; approval starts a week of higher limits; 10 attempts per user per minute", body: S.AddCreatorVideo, response: S.CreatorMe },
  { method: "POST", path: "/api/ops/creators/{user}", summary: "Team-only creator decision or extension; approve_video and reject_video need a video id; application and video decisions accept an optional note, rejections an optional reason", body: S.OpsCreator, response: S.CreatorMe },
  { method: "POST", path: "/api/rewards/redeem", summary: "Redeem a free-credit code; 10 attempts per signed-in user per minute", body: S.RedeemCode, response: S.RedeemedCode },
  { method: "GET", path: "/api/rewards", summary: "The signed-in user’s paid and waiting earned credits, monthly counts and recent servers", response: S.Rewards },
  { method: "GET", path: "/api/credits/today", summary: "Today's free AI pools, shared credit balance and paid pace forecast until the reset; cached for 30 seconds", query: { fresh: "1 to bypass the cache and refresh this owner's entry after a purchase; omit to use the cache" }, response: S.CreditsToday },
  { method: "GET", path: "/api/credits", summary: "The signed-in user's credit ledger, read from camelRun: paid balance and its lots, today's free pools, spend per pool and resource, the last 30 days, and the history of entries (newest first, paged)", query: { range: "day (default: per hour, the last 24 hours) or week (per day, the last 7)", before: "The previous page's history.next" }, response: S.CreditLedger },
  { method: "GET", path: "/api/referrals", summary: "The signed-in user's referral link, counts and display names", response: S.Referrals },
  { method: "GET", path: "/api/referrals/invite/{code}", summary: "Public invite lookup; 404 for an unknown, disabled or inactive link; 429 past 30 requests per client per minute", response: S.ReferralInvite },
  { method: "GET", path: "/api/me", summary: "The signed-in user, their own Discord app usage and limit, and whether Camel's shared app has Discord Activities on", response: S.Me },
  { method: "PATCH", path: "/api/me", summary: "Change the signed-in user's settings: notifyOffline, notifyTips, notifyReferrals, notifyCreditsLow and preferredLocale (each only when given)", body: S.UpdateMe, response: S.Me },
  {
    method: "POST", path: "/api/me/terms", body: S.AgreeToTerms, response: S.Me,
    summary: "Agree to the Terms of Service and Privacy Policy as they are now (version: their date, src/shared/legal.ts), from the web app's dialog: the user's termsAgreed is then true. Again changes nothing (the first agreement stays). 409 terms_changed for any other version",
  },
  { method: "POST", path: "/api/me/create-flow", summary: "The create flow's step a user with no bots yet reached, for operations (where sign-ups stop before making a bot): 204", body: S.CreateFlowStep, status: 204 },
  { method: "POST", path: "/api/me/booted", summary: "The web app started for the signed-in user, for operations (where new accounts stop after signing up): the first time is kept, later ones change nothing. 204", body: S.AppBooted, status: 204 },
  { method: "POST", path: "/api/app-error", summary: "The web app couldn't start, or a page showed its error, for operations; signed in or not. 204; 429 app_error_limited past a client's limit a minute (10; with retryAfter)", body: S.AppError, status: 204 },
  {
    method: "POST", path: "/api/front-door", body: S.FrontDoorEvent, status: 204,
    summary: "A view of the front door (bots.camelai.com/ signed out: the sign-in page) or a press of its Sign in with Discord, with how the visit came, counted by UTC day for operations: no session needed, and nothing about who sent it is kept. 204; 429 front_door_limited past a client's limit a minute (10) or the node's (not counted; with retryAfter)",
  },
  {
    method: "POST", path: "/api/me/community-card", body: S.CommunityCardEvent, status: 204,
    summary: "What happened with the camelAI community card (the signed-in user's communityCard), for its A/B test: each action is kept the first time only, with the server's bucket; shown and the closes only in the shown bucket. join_clicked and dismissed close it for good. 204",
  },
  {
    method: "POST", path: "/api/me/announcement", body: S.AnnouncementEvent, response: S.AnnouncementRecorded,
    summary: "What happened with an announcement in the chat: each action is kept the first time only. Windows show once; tried and dismissed can still close a shown window while it is running. Other announcements must be in the signed-in user's audience now. Returns recorded: whether this action was recorded now. A window opens only after shown returns recorded: true",
  },
  { method: "POST", path: "/api/me/paywall", body: S.PaywallEvent, response: S.Ok, summary: "Record what happened in the signed-in person's paywall: shown, buy or invite, with its trigger and optional product and placement" },
  { method: "GET", path: "/api/camel-bot", summary: "camelBot, the camel app's own Discord user as Discord shows it (DMs, other servers, and a look's missing banner or About me); 502 discord when Discord can't say", response: S.CamelBot },
  {
    method: "POST", path: "/api/me/email/code", body: S.EmailCodeRequest, response: S.EmailCodeSent,
    summary: "Email a 6-digit code to an address the user wants to add (it works 15 minutes; once sent, it replaces the user's older ones). An address counts as its mailbox for the limits (any case, any +tag). 429 code_cooldown within 60 s of the last code for that address; 429 code_limit past 3 codes an hour or 10 a day for the address (whoever asked), or 10 an hour for the user (both with retryAfter); 502 email_send_failed when it couldn't be sent (an older code still works); 503 email_unavailable when this server sends no email",
  },
  {
    method: "POST", path: "/api/me/email/confirm", body: S.EmailConfirm, response: S.Me,
    summary: "Confirm the latest code: its address becomes the user's email (emailSource added), which signing in again never changes. 400 code_wrong; 410 code_expired when it expired or none is pending; 410 code_locked after 5 wrong tries",
  },
  {
    method: "POST", path: "/api/help", body: S.HelpRequest, response: S.HelpSent, status: 201,
    summary: "Send the camel bots team a help request, with what the app knows about the user and the bot attached for the team. 201 with created true; again with the same requestId and the same request, 200 with that request; 409 request_changed when that requestId was sent with another topic, bot, blocking or description (send a changed request with a new requestId). The team is emailed; the user is CC'd on a confirmation when they have an email (replyEmail). 429 help_rate_limited past 5 an hour (with retryAfter)",
  },
  {
    method: "GET", path: "/api/ops/{tool}", response: S.OpsRows,
    summary: "The team's dashboard (OPS_MCP_USERS only: 403 not_team for anyone else), or a bearer OPS_READ_TOKEN (401 invalid_token for another; 429 rate_limited past 60 a minute; 403 not_for_read_token for spend, purchases, money, referrals, rewards, creators, blockers, triage and triage_problem): what /ops/mcp's tool of that name answers (users, bots, signups_daily, after_signin, events_hourly, findings, health, voice, dms, test_servers, front_door_daily, daily, actives, servers, bot_insights, prompt_categories, reports, errors, cohorts, bot_cohorts, first_users, template_starts, announcements, spend, purchases, money, referrals, creators, blockers, bio_test, triage, triage_problem), with its arguments from the query; blockers takes days (1 to 14 UTC days, today's included; 7 by default) and parts (all, the default, or days: the days alone); triage_problem takes key (a problem's key, or its issue's number; 404 triage_off where the triage agent is off)",
    query: {
      days: "signups_daily and daily: 1 to 365 (90 by default); dms, test_servers and front_door_daily: 1 to 365 (30 by default); findings: resolved ones from 1 to 30 days back (7 by default); events_hourly by day, actives and spend: 1 to 90 UTC days (30 by default); reports: 1 to 30 (7 by default)",
      hours: "events_hourly by hour: 1 to 168 (72 by default); errors: 1 to 720 (24 by default)", by: "events_hourly: hour (rows per UTC hour, the default) or day (per UTC day)",
      weeks: "cohorts: 1 to 12 sign-up weeks; bot_cohorts: 1 to 12 go-live weeks (12 by default)", category: "bot_insights: only this category", risk: "bot_insights: review, only bots that need a look",
      team: "announcements, template_starts, spend and test_servers: true to include the team's accounts (false by default); spend also lists them",
    },
  },
  { method: "GET", path: "/api/guilds", summary: "Servers the user manages, and whether the camel app is in each", response: S.Guild.array() },
  { method: "GET", path: "/api/guilds/{guildId}/channels", summary: "A managed server's text channels, as the app sees them", query: { bot: "As this bot's own Discord app sees them" }, response: S.Channel.array() },
  { method: "GET", path: "/api/servers/{guildId}/bots", summary: "The bots installed in a server whose settings for that server the caller may change: every one when they manage it (owner, Administrator or Manage Server, as Discord says now), else the ones they own. 403 not_a_manager when none; 503 discord_unavailable (with Retry-After) when Discord can't say", response: S.ServerBots },
  { method: "GET", path: "/api/servers/{guildId}/bots/{botId}/channels", summary: "The server's channels a channel setting of the bot may offer, as its Discord app sees them (every kind but threads; ones it can't view left out). For the server's managers, and the bot's owner while a member of that server (403 not_in_server: paste an id instead, checked at save). 409 app_not_installed, 429, 503 discord_unavailable when Discord can't say", response: S.ConfigChannels },
  { method: "GET", path: "/api/servers/{guildId}/bots/{botId}/threads", summary: "The server's active threads a page's channel field that takes threads may offer, each with its parent channel: only threads whose channel the channels list offers, no archived ones, a private one only when the bot's app is in it. Rights and failures as for channels", response: S.ConfigThreads },
  { method: "GET", path: "/api/servers/{guildId}/bots/{botId}/roles", summary: "The server's roles a role setting of the bot may offer, highest first: not @everyone, nor bots' or integrations' own roles. Rights and failures as for channels", response: S.ConfigRoles },
  { method: "GET", path: "/api/servers/{guildId}/bots/{botId}/emojis", summary: "The server's custom emojis as the bot's app sees them. Rights and failures as for roles", response: ConfigEmojis },
  { method: "GET", path: "/api/servers/{guildId}/bots/{botId}/members", summary: "Find people in the server through the bot's Discord app. At most 25; the same words in the same server are answered again from a copy for 10 seconds. Rights and failures as for channels; 429 page_rate_limited (with retryAfterMs) past the person's page budget for the bot (300 a minute, 60 at once, shared with its page reads and calls); 404 pages_off when pages are off", query: { q: "Name to find, or a Discord id (17 to 20 digits) for that one member if they are in the server (else an empty list). Required. 1 to 100 characters." }, response: S.ConfigMembers },
  { method: "GET", path: "/api/servers/{guildId}/bots/{botId}/settings", summary: "One bot's settings for this server: its server fields only (never bot-only fields or other servers), each with its inherited value and source. For its owner, editors or the server's managers; they get 404 when the bot isn't installed there. Everyone else gets the same 403 not_a_manager for an absent installation or insufficient rights; 503 discord_unavailable", response: S.BotConfig },
  { method: "PATCH", path: "/api/servers/{guildId}/bots/{botId}/settings", summary: "Change this server's settings of the bot; null uses the bot default. Needs revision, baseRevision and schemaVersion from the read (409 config_conflict means reload). Rights are checked again first; a bot-only field is a 400", body: S.SetBotConfig, response: S.BotConfig },
  { method: "GET", path: "/api/apps", summary: "The user's own Discord apps", response: S.DiscordApp.array() },
  { method: "POST", path: "/api/apps/check", summary: "What a bot token belongs to, and what connecting it would change (nothing is saved)", body: S.AppToken, response: S.AppCheck },
  { method: "POST", path: "/api/apps", summary: `Connect an app with its bot token: camel becomes its interactions endpoint (at most ${MAX_APPS_PER_OWNER}, not counting apps deleted on Discord). Connected again, its name is read from Discord, and the bot it runs follows it`, body: S.AppToken, response: S.DiscordApp },
  { method: "GET", path: "/api/apps/{appId}", summary: "One app", response: S.DiscordApp },
  { method: "PATCH", path: "/api/apps/{appId}", summary: "Change its bot's name, avatar, banner, description or presence (status and activity) on Discord; the bot it runs follows a new name (400 known_name for a popular bot's or Discord's own)", body: S.UpdateApp, response: S.DiscordApp },
  { method: "PUT", path: "/api/apps/{appId}/token", summary: "Give the app a new bot token (after a reset in the developer portal); the bot it runs follows its name", body: S.AppToken, response: S.DiscordApp },
  { method: "PUT", path: "/api/apps/{appId}/client-secret", summary: "Set the app's OAuth2 client secret (checked with Discord): Add to Discord is then one Discord screen for its bot, once installRedirectUri is under its OAuth2 Redirects", body: S.AppClientSecret, response: S.DiscordApp },
  { method: "DELETE", path: "/api/apps/{appId}/client-secret", summary: "Remove the app's client secret: its bot's page picks channels itself", response: S.DiscordApp },
  { method: "POST", path: "/api/apps/{appId}/refresh", summary: "Read the app's profile, intents, Activity entry point and OAuth2 redirects from Discord again. The bot it runs follows its name", response: S.DiscordApp },
  { method: "POST", path: "/api/apps/{appId}/message-content", summary: "Switch the Message Content intent on (until the app needs Discord's privileged-intent review)", response: S.DiscordApp },
  { method: "POST", path: "/api/apps/{appId}/server-members", summary: "Switch the Server Members intent on (until the app needs Discord's privileged-intent review)", response: S.DiscordApp },
  { method: "GET", path: "/api/apps/{appId}/guilds", summary: "The servers the app's bot is in, with about how many members each has", response: S.AppGuild.array() },
  { method: "DELETE", path: "/api/apps/{appId}", summary: "Remove an app (one deleted on Discord, or one no longer wanted): its commands and endpoint are cleared while its token works, and it no longer counts toward the 5. A bot it runs moves back to the camel app in no server, keeping its code, versions, data and history", status: 204 },
  { method: "GET", path: "/api/bots", summary: "The user's bots", response: S.Bot.array() },
  { method: "POST", path: "/api/bots", summary: "Create a bot from the template: on the camel app with `name` (409 name_taken when the user has a bot by that name, known_name for a popular bot's or Discord's or camel's own), or with `appId` under one of the user's own Discord apps from the start, named after it (404 not_found; 409 app_unavailable when it needs a new token, conflict when it runs another bot; 502 discord when Discord refuses the app's commands; 503 apps_unavailable when own apps are off)", body: S.CreateBot, response: S.Bot, status: 201 },
  { method: "GET", path: "/api/bots/{id}/webhooks", summary: "Owner's webhook URLs", response: S.Webhook.array() },
  { method: "POST", path: "/api/bots/{id}/webhooks", summary: "Create a webhook", body: S.NewWebhook, response: S.Webhook },
  { method: "POST", path: "/api/bots/{id}/webhooks/{name}/rotate", summary: "Rotate a webhook URL", response: S.Webhook },
  { method: "DELETE", path: "/api/bots/{id}/webhooks/{name}", summary: "Remove a dynamic webhook", status: 204 },
  { method: "GET", path: "/api/bots/{id}", summary: "One bot, including its Activity setup checklist when it runs on its own Discord app", response: S.Bot },
  { method: "GET", path: "/api/bots/{id}/hello", summary: "The bot's hello as the success screen offers it now, at its first go-live (src/api/first-users.ts): offer null when there's none to offer here", response: S.Hello },
  {
    method: "POST", path: "/api/bots/{id}/hello", body: S.HelloEvent, response: S.HelloResult,
    summary: "What happened to the bot's hello offer: shown, copied or dismissed are kept the first time; post posts it now as the bot, in its channel, mentioning no one (once: posted already, its link again). 409 cannot_post when it can't post there (nothing sent; the message says why: what its role lacks, or it isn't added there); 409 no_offer when there's no open offer (the control arm, a bot live before the test, or one copied or dismissed); 409 not_in_a_server; 503 hello_unavailable",
  },
  { method: "PATCH", path: "/api/bots/{id}", summary: "Rename, describe, choose its emoji and its colour, upload its picture (Camel's: on the camel app only, else 409 own_app; 400 invalid_image, 413 image_too_large), pause or resume. Only a bot on the camel app is renamed here: under its own app, 409 name_from_app (rename the app); 409 name_taken when the user has a bot by that name, known_name for a popular bot's or Discord's or camel's own", body: S.UpdateBot, response: S.Bot },
  { method: "DELETE", path: "/api/bots/{id}", summary: "Delete the bot (its commands leave every server)", status: 204 },
  { method: "PUT", path: "/api/bots/{id}/made-with", summary: `Show its "Made with camelAI" line, or take it off (paid credits). Off is free on all bots with camelBot Pro and up to ${TIER_LIMITS.plus.madeWithFreeBots} bots with camelBot Plus. Other bots cost 100 credits every 30 days, the first now (unless a paid period is still running), renewed from their credits until they're short, when the line comes back. On frees its place in the plan and stops renewing, with no refund. Discord gets the About me again (its servers shortly, its own app at once). 402 credits_short (nothing taken; the message says how many they have and links the store); 409 price_changed when \`expect\` isn't what turning it off costs now (nothing charged or changed; the message says the price now); 503 credits_unavailable while paid credits are off`, body: S.SetMadeWith, response: S.Bot },
  { method: "PUT", path: "/api/bots/{id}/safety-limits", summary: "Raise its safety limits, for this bot only: its moderation and role actions a minute, whether those past it wait for room instead of failing, up to 300 a minute on the camel app and 1,000 on its own Discord app, and the moderation breaker's limit for each kind, up to 5 times its default (400 otherwise). Recorded with who set them and when; all at their defaults sets it back. Its signed-in owner and editors can change these limits. camel-builder can't", body: S.SafetyLimitsInput, response: S.Bot },
  { method: "GET", path: "/api/bots/{id}/profile", summary: "Its profile in its servers on the camel app (name, picture, banner, bio), and whose look each server shows: every camel bot in a server is camelBot's one member there, so a server shows one bot's profile: the first added there with a profile (else camelBot's own)", response: S.ServerProfile },
  { method: "PUT", path: "/api/bots/{id}/profile", summary: "Change its profile (fields left out stay); its servers that show it are updated in Discord shortly. 409 own_app under its own Discord app (its app's profile is its own); 400 invalid_image, known_name (a new display name that's a popular bot's or Discord's or camel's own); 413 image_too_large", body: S.UpdateBotProfile, response: S.ServerProfile },
  { method: "DELETE", path: "/api/bots/{id}/profile", summary: "Remove its profile: its servers show camelBot's own look (or another camel bot's there). Its picture in Camel stays", response: S.ServerProfile },
  { method: "PUT", path: "/api/bots/{id}/app", summary: "Run the bot under one of the user's own Discord apps, or back under the camel app (appId null); its commands move with it. Under its own app it takes the app's name (numbered when the user has a bot by that name); back on the camel app it keeps its name (409 conflict when that collides in one of its servers, known_name when it's a popular bot's or Discord's own). 502 discord when Discord refuses its commands there or doesn't answer (the move stands, and moving it there again syncs them); 422 manifest_invalid when its released commands don't fit its app (the move stands)", body: S.SetBotApp, response: S.Bot },
  { method: "GET", path: "/api/bots/{id}/files", summary: "The bot's saved code: its files", response: S.FileEntry.array() },
  { method: "GET", path: "/api/bots/{id}/pages", summary: "Accessible pages in an installed guild or the owner's draft preview", query: { guild: "Installed server id; optional in preview", preview: "true for isolated draft", as: "With preview=true: owner (the default), admin or member, to see the draft with only a server admin's rights, or as the test server's member (Sam) would. It only narrows what the owner sees. 400 without preview=true or on another value" }, response: PageSummary.array() },
  { method: "GET", path: "/api/bots/{id}/pages/{page}", summary: "Viewer-pruned page tree, version and resolved config", query: { guild: "Installed server id; optional in preview", preview: "true for isolated draft", as: "With preview=true: owner (the default), admin or member, as on the list", kit: "The kit the asking tab draws (3). A tab from before kits (kit 1 or none) gets a Text line asking to reload when the page needs a newer kit. Tabs on kit 2 or later draw their own line" }, response: PageView },
  { method: "POST", path: "/api/bots/{id}/pages/data", summary: "Read-only page data; each fetch is authorized and answered separately", body: PageDataInput, response: PageDataResult.array() },
  { method: "POST", path: "/api/bots/{id}/pages/call", summary: "Page method with fresh authorization and transactional call-id dedupe. Picker values are checked before the method runs. 400 field_invalid for a bad pick, with `error.field` the Field's name (also past 25 people across the method's member fields), or with no field when the bot's app is no longer in the server. Each person it asks Discord about, and each Discord request a channel or role check sends, costs one more of the page budget's 300 a minute (429 page_rate_limited). 503 page_unavailable when Discord can't answer the check quickly", body: PageCallInput, response: PageCallResult },
  { method: "GET", path: "/api/public-bots/{code}/dashboard", summary: "Signed-in viewer's shared servers for a public bot's dashboard; bot id only for owners, editors and managers", response: S.PublicDashboard },
  { method: "GET", path: "/api/public-bots/{code}/pages", summary: "Accessible released pages through a public code; no preview or view-as", query: { guild: "Installed server id" }, response: PageSummary.array() },
  { method: "GET", path: "/api/public-bots/{code}/pages/{page}", summary: "A released page pruned for the signed-in viewer through a public code", query: { guild: "Installed server id" }, response: PageView },
  { method: "POST", path: "/api/public-bots/{code}/pages/data", summary: "Read-only page data through a public code; no preview or view-as", body: PublicPageDataInput, response: PageDataResult.array() },
  { method: "POST", path: "/api/public-bots/{code}/pages/call", summary: "Page method through a public code with fresh authorization and call-id dedupe", body: PublicPageCallInput, response: PageCallResult },
  { method: "POST", path: "/activity/api/session", summary: "Open a session with a Discord Activity authorization code. Reads no cookie.", body: ActivitySessionInput, response: ActivitySession },
  { method: "POST", path: "/activity/api/app-error", summary: "Report an Activity startup or page error. A live bearer identifies the person. Anonymous reports count by address. Reads no cookie. Returns 429 app_error_limited after ten reports a minute.", body: S.AppError, status: 204 },
  { method: "GET", path: "/activity/api/bots", summary: "List bots this person can open. Takes Authorization: Bearer <session>. Reads no cookie.", response: ActivityBots },
  { method: "POST", path: "/activity/api/bot", summary: "Choose a bot for this session. Takes Authorization: Bearer <session>. Reads no cookie.", body: ActivityChooseInput, response: ActivityChosen },
  { method: "GET", path: "/activity/api/pages", summary: "List this bot's released pages and return the session's image key. Takes Authorization: Bearer <session>. Reads no cookie.", response: ActivityPages },
  { method: "GET", path: "/activity/api/pages/{page}", summary: "Read a page tree and its image key. Takes Authorization: Bearer <session>. Reads no cookie.", query: { kit: "The kit the Activity draws" }, response: ActivityPageView },
  { method: "POST", path: "/activity/api/pages/data", summary: "Read page data for this server. Takes Authorization: Bearer <session>. Reads no cookie.", body: ActivityPageDataInput, response: PageDataResult.array() },
  { method: "POST", path: "/activity/api/pages/call", summary: "Call a page method from this Activity. Takes Authorization: Bearer <session>. Reads no cookie.", body: ActivityPageCallInput, response: PageCallResult },
  { method: "GET", path: "/activity/api/pages/img", summary: "Read a page image. Takes the tree's image key in place of Authorization: Bearer <session>. Reads no cookie.", query: { u: "Allowed image URL", k: "This session's image key" }, produces: "image/*" },
  { method: "GET", path: "/activity/api/servers/{guild}/bots/{bot}/channels", summary: "A page picker's channels: GET /api/servers/{guildId}/bots/{botId}/channels for the session's viewer, with its rights and failures. Takes Authorization: Bearer <session>. Reads no cookie. 400 when the server or bot isn't the session's", response: S.ConfigChannels },
  { method: "GET", path: "/activity/api/servers/{guild}/bots/{bot}/threads", summary: "A page picker's active threads, as GET /api/servers/{guildId}/bots/{botId}/threads, for the session's viewer. Bearer and refusals as for channels", response: S.ConfigThreads },
  { method: "GET", path: "/activity/api/servers/{guild}/bots/{bot}/roles", summary: "A page picker's roles, as GET /api/servers/{guildId}/bots/{botId}/roles, for the session's viewer. Bearer and refusals as for channels", response: S.ConfigRoles },
  { method: "GET", path: "/activity/api/servers/{guild}/bots/{bot}/emojis", summary: "A page picker's custom emojis, as GET /api/servers/{guildId}/bots/{botId}/emojis, for the session's viewer, on their page budget. Bearer and refusals as for channels", response: ConfigEmojis },
  { method: "GET", path: "/activity/api/servers/{guild}/bots/{bot}/members", summary: "Find people for a page picker, as GET /api/servers/{guildId}/bots/{botId}/members, for the session's viewer, on their page budget. Bearer and refusals as for channels", query: { q: "Name to find, or a Discord id. 1 to 100 characters." }, response: S.ConfigMembers },
  { method: "GET", path: "/api/pages/img", summary: "Bounded image proxy for allowed HTTPS hosts, without forwarded credentials", query: { u: "Allowed image URL" }, produces: "image/*" },
  { method: "GET", path: "/api/bots/{id}/config", summary: "Owner settings from the live manifest, or current draft with preview=true; values are independent of releases", response: S.BotConfig, query: { preview: "true: use the current draft and isolated preview values" } },
  { method: "GET", path: "/api/bots/{id}/config/test-settings", summary: "Bot-wide test settings that can be copied to the live bot. Empty before publishing", response: S.TestSettings },
  { method: "POST", path: "/api/bots/{id}/config/test-settings", summary: "Copy the chosen test settings to the live bot. Returns 409 not_published before publishing or 409 config_conflict if a selected key is no longer offered or its test value changed", body: S.CopyTestSettings, response: S.BotConfig },
  { method: "GET", path: "/api/bots/{id}/config/preview-targets", summary: "The test server's channels, roles, emojis and people, for Preview pickers. Channels and roles may come from a copied server. People are the owner (when they signed in with Discord), Alex and Sam. Owner only", response: PreviewConfigTargets },
  { method: "PATCH", path: "/api/bots/{id}/config", summary: "Set owner settings without a release; null resets a value. 409 config_conflict means reload settings. preview=true changes isolated preview values", body: S.SetBotConfig, response: S.BotConfig, query: { preview: "true: use the current draft and isolated preview values" } },
  { method: "GET", path: "/api/bots/{id}/secrets", summary: "List secret metadata. Owners see every secret and who set it. Editors see only secrets they set.", response: S.BotSecrets },
  { method: "GET", path: "/api/bots/{id}/secrets/{name}/ask", summary: "What camel-builder's waiting request for this secret asks for (its hosts and body setting), for the bot's owner", response: S.SecretAsk },
  {
    method: "PUT", path: "/api/bots/{id}/secrets/{name}", body: S.SetBotSecret, response: S.BotSecret,
    summary: "Add a secret, or give it a new value (kept encrypted; its code reads it as ctx.secrets.NAME, which only ctx.fetch sends). 400 invalid_name or invalid_value; 409 too_many past 10; 503 secrets_unavailable without a vault",
  },
  { method: "DELETE", path: "/api/bots/{id}/secrets/{name}", summary: "Remove a secret as the bot owner or an editor who set it", status: 204 },
  { method: "GET", path: "/api/bots/{id}/files/{path}", summary: "One file of the saved code (path may contain /)", response: S.FileContent },
  { method: "POST", path: "/api/bots/{id}/check", summary: "Bundle and typecheck the saved code: its manifest and handlers, or its problems", response: S.CheckResult },
  { method: "POST", path: "/api/bots/{id}/preview", summary: "Run the saved code for one event against the bot's preview database, in its test channel's transcript; Discord actions are recorded, not sent", body: S.PreviewRequest, response: S.PreviewRun },
  {
    method: "GET", path: "/api/bots/{id}/preview", summary: "The test channel's runs (the owner's and their camel-builder's) written after a rev", response: S.PreviewRuns,
    query: { after: "A rev: runs written after it (0, the default: every run kept)", wait: "Any value: wait up to 20 s for one when there are none yet" },
  },
  {
    method: "POST", path: "/api/bots/{id}/preview/files", status: 201, response: S.PreviewFile,
    summary: "A file for the bot's test channel (the request's body, 20 MB at most, its type the content type; X-File-Name its name, URI-encoded; X-Voice-Seconds makes it a voice message), to attach to a message there by id. Kept a week",
  },
  { method: "POST", path: "/api/bots/{id}/voice/preview", summary: "Hear a voice the bot could speak in: `text` (else a line with its name; 120 characters at most) said in `voice`, as WAV streamed as it is made (never cached), from the owner's camel-builder budget. 429 voice_preview_limit past 30 an hour (with retryAfter); 502 voice_preview_failed when camelRun can't make it (its message says why); 404 voice_off where voice is off", body: S.VoicePreviewRequest, produces: "audio/wav" },
  { method: "GET", path: "/api/bots/{id}/preview/data", summary: "The bot's test data: its tables, their columns and how many rows", response: S.PreviewTables },
  { method: "POST", path: "/api/bots/{id}/preview/data", summary: "Read the bot's test data: one SELECT statement, run and rolled back (nothing it does is kept)", body: S.PreviewQuery, response: S.PreviewQueryResult },
  { method: "GET", path: "/api/bots/{id}/preview/schedules", summary: "The schedules and alarms the bot set in its preview (its test data's own), soonest first; its manifest's are in check", response: S.PreviewSchedule.array() },
  { method: "DELETE", path: "/api/bots/{id}/preview", summary: "Start the preview database afresh", status: 204 },
  { method: "GET", path: "/api/bots/{id}/preview/server", summary: "Which server the test channel copies (its channels, roles and server details; never members or messages): copying null for the made-up server, with problem when a copy couldn't be made. choices: the servers the person manages, each ready when the bot's app is in it, else with addUrl. 503 server_copies_unavailable where copies are off", response: S.PreviewServer },
  { method: "POST", path: "/api/bots/{id}/preview/server/events", summary: "Record the owner's test-server picker opening or Add bot click; 204 even when counting is off; 429 past ten events per person per minute", body: S.PreviewServerEvent, status: 204 },
  { method: "PUT", path: "/api/bots/{id}/preview/server", summary: "Pick the server the test channel copies, or the made-up server (guild null). What earlier tests made of the old one goes; the test data stays. 403 not_a_manager for a server the person doesn't manage; 409 not_added (with addUrl) while the bot's app isn't in it", body: S.SetPreviewServer, response: S.PreviewServer },
  { method: "GET", path: "/api/bots/{id}/versions", summary: "Versions, newest first", response: S.Version.array() },
  { method: "POST", path: "/api/bots/{id}/release", summary: "Release a version, or a new one from the saved code: 422 draft_invalid, with its problems, unless it checks clean (types included)", body: S.Release, response: S.Version },
  { method: "PATCH", path: "/api/bots/{id}/versions/{version}", summary: "Label a version (\"1.1\"), or take its label off (null): 400 for a label that isn't one, 409 label_taken when another of the bot's versions has it", body: S.VersionLabel, response: S.Version },
  { method: "GET", path: "/api/bots/{id}/versions/{version}/files", summary: "A version's files, as released (404 source_not_recorded for versions released before sources were kept)", response: S.FileEntry.array() },
  { method: "GET", path: "/api/bots/{id}/versions/{version}/files/{path}", summary: "One file of a version (path may contain /)", response: S.FileContent },
  { method: "GET", path: "/api/bots/{id}/versions/{version}/download", summary: "A zip of a version's files, with camel-bots-version.json describing it", produces: "application/zip" },
  { method: "POST", path: "/api/bots/{id}/versions/{version}/rollback", summary: "Roll back: release a new version made from this one's files, and make them the saved code and the builder's draft (409 source_not_recorded when they were not kept; 409 version_incompatible when its script no longer loads on the current runtime: its files then go into the builder's draft instead, the draft before them kept as a snapshot, for camel-builder to fix; 409 manager_busy while a shared bot's manager agent works on a brief)", response: S.Version },
  { method: "POST", path: "/api/bots/{id}/draft/reset", summary: "Non-destructively reset draft HEAD to the live version (default), pre-brief checkpoint, or a released version number without touching the live bot (409 manager_busy while its manager works on a brief)", body: S.ResetDraft, response: S.DraftReset },
  { method: "GET", path: "/api/bots/{id}/diff", summary: "Diff the bot's CamelFS draft against the live release (or any two refs/versions/commits)", query: { from: 'Base ref, commit SHA, "live" (default), "pre_brief", or version number', to: "Target ref, commit SHA, or version number (default: refs/heads/main)", path: "Optional file path or prefix filter", statOnly: "1 for file stats without unified diff patches", maxBytes: "Optional max patch bytes" }, response: S.BotDiff },
  { method: "GET", path: "/api/bots/{id}/install", summary: "The link that adds the bot to a server picked on Discord's screen, and comes back to /bots/:id?installed=1&guildId= to pick its channel there (a voice bot that reads no channel, or allChannels: ?added=1, in every channel) (a bot under its own app: 409 needs_client_secret until the app has one, needs_redirect until installRedirectUri is among its OAuth2 redirects). After a direct add, the signed-in owner's redirect includes &testSettings=<count> for a successful copy or &testSettings=failed for a refused copy.", query: { guildId: "Only this server, one the person picked (else Discord's dropdown, nothing preselected)", testSettings: "Comma-separated list of 1 to 20 distinct, currently offered keys. A server-side add copies their test values before binding. A changed selection skips the whole copy." }, response: S.InstallLink },
  { method: "GET", path: "/api/bots/{id}/next-steps", summary: "What adding it asks next and how people use it: whether it needs a text channel, and for a voice bot its join command, names and how it answers", response: S.NextSteps },
  { method: "GET", path: "/api/bots/{id}/reach", summary: "Where messages can't reach a bot under its own app: its channels its app's role can't see or post in, and ones its owner wrote in that it isn't added to", response: S.BotReach },
  { method: "GET", path: "/api/bots/{id}/changes", summary: "What publishing now would release: the next version, and the code files and commands changed since the live one", response: S.BotChanges },
  { method: "GET", path: "/api/bots/{id}/public-link", summary: "The public page, Terms/Privacy links, Camel's app switch and other-server count, for the owner or an editor. Creates a fixed own-app code on first need; PUBLIC_LINKS=off returns available=false and page=null", response: S.PublicLink },
  { method: "PUT", path: "/api/bots/{id}/public-link", summary: "Turn on the public add link (owner only). Needs a live bot on Camel's app, server storage and an unreserved name; otherwise 409 with the reason", response: S.PublicLink },
  { method: "DELETE", path: "/api/bots/{id}/public-link", summary: "Turn off the link (owner only). With remove=1 also unbind every other server, without blocking", response: S.PublicLink, query: { remove: "1 to remove the bot from every other server too" } },
  { method: "POST", path: "/api/bots/{id}/public-link/code", summary: "Replace the code (owner only). The old link stops working at once; own apps return 409 link_fixed", response: S.PublicLink },
  { method: "PUT", path: "/api/bots/{id}/public-texts/{kind}", summary: "Save plain Terms or Privacy text (owner only). Empty restores the ready-made text; over 40,000 raw or 20,000 normalized characters returns 400 text_too_long", body: S.PutPublicText, response: S.PublicLink },
  { method: "DELETE", path: "/api/bots/{id}/public-texts/{kind}", summary: "Restore the ready-made Terms or Privacy (owner only)", response: S.PublicLink },
  { method: "GET", path: "/api/bots/{id}/public-servers", summary: "Other servers, newest first, 50 a page (owner or editor). q matches the server name without case; cursor is the previous next", response: S.PublicServers, query: { q: "Server name, case-insensitive", cursor: "The previous page’s next cursor" } },
  { method: "DELETE", path: "/api/bots/{id}/public-servers/{guild}", summary: "Remove the bot from this server (owner or editor). On Camel's app, block public re-adds. On its own app, Remove only unbinds; the app stays in that server, answering mentions and commands, until a server admin kicks it", status: 204 },
  { method: "GET", path: "/api/public-bots/{code}", summary: "Public bot look, released commands and permissions. No account needed; 404 link_off for an ended link", response: S.PublicBot },
  { method: "GET", path: "/api/public-bots/{code}/terms", summary: "Public Terms: owner text or null for the ready-made text, and date. No released facts", response: S.PublicBotText },
  { method: "GET", path: "/api/public-bots/{code}/privacy", summary: "Public Privacy: owner text or null for the ready-made text, date, and released facts only for ready-made text", response: S.PublicBotText },
  { method: "POST", path: "/api/public-bots/{code}/report", summary: "Report a public bot. No account needed; usual mutation CSRF headers required. At most five reports per client per minute", body: S.PublicBotReport, status: 204 },
  { method: "GET", path: "/api/bots/{id}/transfer/check", summary: "Owner only. Preview name_taken, not_on_app_team, too_soon, voice_live, made_with_renewing, plan_live_bots and plan_apps. The editor’s counts and tier are private. Uses a recent Discord team check or asks Discord for a ready app. An unknown verdict is omitted. Missing to returns 400 invalid_request. An editor calling this route gets 403 owner_only. An inaccessible bot or a target who is not an editor returns 404 not_found. A banned participant or bot returns 409 banned. Up to 30 checks per minute per owner and bot (429 rate_limited). Before migration, returns 503 transfers_unavailable.", query: { to: "User id of a current editor" }, requiredQuery: ["to"], response: S.TransferCheck },
  { method: "POST", path: "/api/bots/{id}/transfer", summary: "Offer ownership to a current editor for seven days. The owner confirms with the editor’s Discord username or the bot name if no username is saved. Success lists current blockers to accepting by code. Send can return 400 confirm_mismatch, 409 not_editor, banned, too_soon, transfer_exists, rate_limited or discord_unavailable, or 503 transfers_unavailable.", body: S.SendTransfer, response: S.SentTransfer },
  { method: "DELETE", path: "/api/bots/{id}/transfer", summary: "Cancel the current owner's waiting transfer. Returns 404 if none is waiting.", status: 204 },
  { method: "POST", path: "/api/bots/{id}/transfer/accept", summary: "Accept a waiting transfer as its recipient. Returns the bot with its new owner. Up to 10 attempts per minute per transfer (429 rate_limited). A plan limit returns 402 tier_limit. Other cap refusals include count, limit and adds, plus scope for feeds and Twitch. A Discord timeout or outage returns 409 discord_unavailable.", body: S.AnswerTransfer, response: S.AcceptedTransfer },
  { method: "POST", path: "/api/bots/{id}/transfer/decline", summary: "Decline a waiting transfer as its recipient.", body: S.AnswerTransfer, status: 204 },
  { method: "GET", path: "/api/bots/{id}/sharing", summary: "Whether the bot is shared, its editors and their usernames. The owner sees pending named invites oldest first, transfer problems for each editor and whether the bot’s Made with camelAI line is hidden now. The sender and recipient see their waiting transfer, its current problems and facts.", response: S.BotSharing },
  { method: "PUT", path: "/api/bots/{id}/sharing", summary: "Share the bot (its owner): its manager agent writes its code from now on. Again changes nothing. 403 owner_only for a collaborator", response: S.BotSharing },
  { method: "DELETE", path: "/api/bots/{id}/sharing", summary: "Unshare the bot (its owner): its editors leave and pending invites are revoked, its manager agent stops, and its owner's camel-builder writes its code again; its draft and versions stay. 403 owner_only for a collaborator", response: S.BotSharing },
  { method: "GET", path: "/api/bots/{id}/editor-invite-card", summary: "The editor invite made by this approval card, for its owner", query: { card: "The reference from the approved call" }, response: S.EditorInviteCard },
  { method: "POST", path: "/api/bots/{id}/invites", summary: "Invite one Discord username (its owner): a one-use link, returned only here. Replaces only that username's pending invite; the first join shares the bot. 403 owner_only for a collaborator", body: S.BotInviteInput, response: S.BotInvite, status: 201 },
  { method: "DELETE", path: "/api/bots/{id}/invites/{invite}", summary: "Cancel one pending invite (its owner): other invites and people who joined stay. 404 for no such pending invite. 403 owner_only for a collaborator", response: S.BotSharing },
  { method: "DELETE", path: "/api/bots/{id}/collaborators/{user}", summary: "Remove a collaborator (its owner), or leave the bot (a collaborator, as themselves). 403 owner_only for a collaborator removing someone else; 404 when they don't work on it", status: 204 },
  { method: "GET", path: "/api/bots/{id}/history", summary: "Who changed what on the bot, newest first, 50 at a time (?cursor for older ones), kept 90 days: who (display name, @username, picture; never an id), how and what, with names for servers, channels and editors. For its owner and editors; an editor sees neither the owner's invites nor secret names", query: { cursor: "The previous page's nextCursor" }, response: S.BotHistory },
  { method: "GET", path: "/api/bots/{id}/activity", summary: "A shared bot's activity: who asked its manager agent for what, newest first, with each brief's status and the manager agent's one-line summary; never anyone's words or brief. For its owner and collaborators", response: S.BotActivity },
  { method: "GET", path: "/api/bot-invites/{token}", summary: "Preview a named invite for the signed-in person: ok, joined, yours, not_for_you, used or ended (always 200). A username mismatch reveals no bot or owner details", response: S.BotInvitation },
  { method: "POST", path: "/api/bot-invites/{token}/join", summary: "Join once as the named Discord username; the first join shares the bot. Current editors and the owner change nothing. 404 for an ended invite, 410 for a used invite, 403 for a different username", response: S.BotSharing },
  { method: "POST", path: "/api/bots/{id}/bindings", summary: "Put the bot in a channel, or in every channel of a server (allChannels)", body: S.CreateBinding, response: S.Bot, status: 201 },
  { method: "DELETE", path: "/api/bots/{id}/bindings/{guildId}/{channelId}", summary: "Take the bot out of a channel; channelId \"all\": out of a server where it hears every channel", status: 204 },
  { method: "GET", path: "/api/bots/{id}/events", summary: "Recent events, newest first", query: { cursor: "From a page's nextCursor", ignored: "hide: leave out what the bot ignored (an event's `ignored`); everything by default" }, response: S.EventPage },
  { method: "GET", path: "/api/bots/{id}/logs", summary: "Recent logs, newest first", query: { cursor: "From a page's nextCursor" }, response: S.LogPage },
  { method: "GET", path: "/api/bots/{id}/live", summary: "Server-sent events: `event` (a BotEvent) and `log` (a BotLog) as they are recorded", produces: "text/event-stream" },
  { method: "GET", path: "/api/bots/{id}/export", summary: "The bot's live data: its SQLite database, or with per-server storage a zip of shared.sqlite and servers/<guild>.sqlite (413 export_too_large past 16 GB)", produces: ["application/vnd.sqlite3", "application/zip"] },
  { method: "GET", path: "/api/template-starts/{id}", summary: "The owner's page start: slug, picks, arm and bot. 404 for another owner or after 24 hours", response: S.TemplateStart },
  { method: "POST", path: "/api/template-starts/{id}/start", summary: "Make and save the template bot once. 409 start_starting while claimed; 410 start_used after deletion. templated false falls back to a builder kickoff", body: S.StartTemplate, response: S.TemplateStarted, status: 201 },
  { method: "GET", path: "/api/ideas/{ideaId}", summary: "A new bot's idea the user opened a link with (GET /new?prompt=…&ref=…, which answers /new?idea={ideaId}): its prompt, and the bot made from it if one was. 404 when it is someone else's or a day old", response: S.Idea },
  { method: "POST", path: "/api/ideas/{ideaId}/start", summary: "Make the idea's bot on the camel app, once (named `name`, numbered when taken): 201 with created true; again, 200 with the bot made the first time; 409 idea_starting while the first call is still making it; 410 idea_used once that bot was deleted", body: S.StartIdea, response: S.IdeaStarted, status: 201 },
  {
    method: "POST", path: "/api/dictation", response: S.Dictation,
    summary: "What a recording says, for the web app's microphone button (the request's body: 16 kHz WAV, 10 minutes at most). Nothing is kept. 502 dictation_failed when camelRun can't transcribe it",
  },
  { method: "GET", path: "/api/builder", summary: "The user's camel-builder chat: its route, its agent (null until the chat first opens) and the bot open in it", response: S.BuilderState },
  { method: "GET", path: "/api/builder/budget", summary: "The user's camel-builder budget today (UTC), and what their builder's turns and their bots' previews (their AI) spent of it", response: S.BuilderBudget },
  {
    method: "POST", path: "/api/builder/files", status: 201, response: S.BuilderFile,
    summary: "A file to attach to the user's next message to camel-builder (the request's body, 20 MB at most, its type the content type; X-File-Name its name, URI-encoded): saved in camel-builder's workspace, and named in the message by its path (the chat's send data `files: [{path, name}]`), which tells camel-builder of it (and, to a model that can't see pictures, what a picture shows)",
  },
  { method: "POST", path: "/api/builder/session", summary: "A browser token for the user's camel-builder agent (made now if need be), and the chat endpoint", response: S.BuilderSession },
  { method: "POST", path: "/api/autocomplete-session", summary: "A short-lived browser session token for HyperWrite Autocomplete in the camel-builder chat composer, or { enabled: false } when autocomplete is not configured", response: S.AutocompleteSession },
  { method: "GET", path: "/api/builder/briefs/{briefId}", summary: "The requester's manager brief lifecycle, without a prompt, conversation or ledger. Other people and revoked collaborators get 404. This read needs no AI turn or credit.", response: S.ManagerBriefState },
  { method: "POST", path: "/api/builder/briefs/{briefId}/stop", summary: "Stop the user's own manager brief. Pending work is cancelled before dispatch; a running request is aborted by id, keeping its writer until completion is confirmed. Other people's briefs stay queued. 404 otherwise.", status: 204 },
  { method: "GET", path: "/api/builder/secret-requests/{requestId}", summary: "A Discord app's client secret camel-builder asked the user for (request_client_secret: its url input's page is /client-secret/{requestId}). The user's own only", response: S.SecretRequest },
  { method: "POST", path: "/api/builder/secret-requests/{requestId}", summary: "Add the client secret camel-builder asked for: checked with Discord and sealed as the app's Settings do, and camel-builder's question answered as the user. 409 request_closed when done or expired; invalid_secret when Discord refuses it (the request stays open)", body: S.AppClientSecret, response: S.SecretAdded },
  { method: "GET", path: "/api/builder/token-requests/{requestId}", summary: "A bot token camel-builder asked the user for (request_bot_token: its url input's page is /connect/{requestId}): what it is for, and whether it is still open. The user's own only (404 otherwise)", response: S.TokenRequest },
  { method: "POST", path: "/api/builder/token-requests/{requestId}", summary: "Add the token camel-builder asked for: the app is connected (or given it), and camel-builder's question is answered as the user, without the token (answered false: accept it from the chat). 409 request_closed when a token was added already or is being added now, it expired, its app was removed, or camel-builder no longer waits on it; connect errors as POST /api/apps, and the request stays open", body: S.AppToken, response: S.TokenAdded },
];
