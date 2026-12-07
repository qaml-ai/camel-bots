import type { BotConfigView, ConfigPatch, TestSetting } from "@shared/bot-config";
import type { BotPageSummary, BotPageView, PageCallRequest, PageCallResponse, PageDataRequest, PageDataResult, PagePicture, PagePictureList, PageScope } from "./pages";
import type { CreditProduct, PaywallAction, PaywallPlacement, PaywallTrigger } from "@shared/paywall";
import type { ChatInput, ChatSnapshot, InputAnswer, InputValue } from "@camelai/run/chat";
import type { CreateFlowStep } from "@shared/create-flow-steps";
import type { Announcement, AnnouncementAction } from "@shared/announcements";
import type { AppPage } from "@shared/app-start";
import type { FrontDoorEvent, FrontDoorSource } from "@shared/front-door";
import type {
  ManagerBriefState, TemplateStart, TemplateStarted, StartTemplate, AppErrorReport,
  HelloAction, HelloDraft,
  OpsActiveDay, OpsBlockerDay, OpsBlockers, OpsBot, OpsBotCohort, OpsBotInsights, OpsCohort, OpsDay, OpsFinding, OpsHealth, OpsHour, OpsRange, OpsReport, OpsServer, OpsMoney, OpsSignup, OpsSpend, OpsTriage, OpsTriageProblem, OpsUser,
  AppCheck, AutocompleteSession, Dictation, BotChanges, BuilderFile, BotReach, NextSteps, SecretRequest, AppGuild, AppPatch, Bot, BuilderBudget, BuilderState, DiscordApp, BotFile, BotPatch, CheckResult, SafetyLimits, Channel, CommunityCardAction, EmailCodeSent, EventPage, Guild, HelpRequest, HelpSent, Idea, IdeaStarted, LiveMessage, LogLine, Me, NewBot, Page, PreviewFile, PreviewQueryResult, PreviewRequest, PreviewRun, PreviewRuns, PreviewSchedule, PreviewServer, PreviewTables, ProfilePatch, ServerBots, ServerProfile, ConfigChannel, ConfigRole, ConfigTargets, ConfigThread, ServerEmoji, ServerMember, BotSecret, BotSecrets, SecretAsk, TokenRequest, TokenRequestAnswer, StartIdea, Version, CamelBotProfile,
} from "./types";

/** The chat's snapshot, and whether the conversation so far has been read: until then, no messages means not yet. */
export type BuilderSnapshot = ChatSnapshot & { loaded: boolean };

/** What goes with a message: `viewing`, the bot the person has open in the app (the server passes it on as metadata). */
export interface BuilderSend {
  /** `files`: those attached (uploadBuilderFile), named by path; the server tells camel-builder of them. */
  data?: { viewing?: string; files?: Array<{ path: string; name: string }> };
}

/**
 * The person's camel-builder chat, about all their bots: the part of `@camelai/run/chat`'s AgentChat the UI uses, so
 * the mock can stand in for it. It waits on the person through inputs (`snapshot.inputs`, and on their tool parts):
 * a question ("Which bot?"), an approval (publish, roll back, delete), or a url (a bot token, at /connect/<id>).
 */
export interface BuilderChat {
  getSnapshot(): BuilderSnapshot;
  subscribe(listener: () => void): () => void;
  /** Sends a message; resolves to its id (kept when the agent's copy of it arrives). */
  send(text: string, options?: BuilderSend): Promise<{ id: string } | void>;
  /** Answers an input: true/false for an approval or a url, a label (or labels, or own words) for a question. */
  answer(input: ChatInput | string, value: InputValue | InputAnswer): Promise<void>;
  decline(input: ChatInput | string): Promise<void>;
  /** Sends a message that failed again, as itself (the same id, so it's never sent twice). */
  retry(messageId: string): Promise<void>;
  /** The page of history before the oldest message shown; false when there is none (`snapshot.hasOlder`). */
  loadOlder(): Promise<boolean>;
  /** A short-lived link to one of camel-builder's files (in its workspace, like a picture the person sent). */
  fileUrl(path: string): Promise<string>;
  stop(): Promise<void>;
  destroy(): void;
}

/** Everything the web app asks of the server; `real.ts` calls it, `mock.ts` imitates it. */
export interface Api {
  mode: "mock" | "real";
  creatorMe(): Promise<import("./types").CreatorMe>;
  checkCreatorCode(code: string): Promise<import("./types").CreatorCodeCheck>;
  applyCreator(input: import("./types").ApplyCreator): Promise<import("./types").CreatorMe>;
  addCreatorVideo(input: import("./types").AddCreatorVideo): Promise<import("./types").CreatorMe>;
  withdrawCreator(): Promise<import("./types").CreatorMe>;
  opsCreator(user: string, input: import("./types").OpsCreator): Promise<import("./types").CreatorMe>;
  redeemCode(code: string): Promise<import("./types").RedeemedCode>;
  rewards(): Promise<import("./types").Rewards>;
  /** The person's credit ledger (GET /api/credits): `range` the spend's window, `before` the history's next page. */
  credits(options?: { range?: import("./types").CreditRange; before?: number }): Promise<import("./types").CreditLedger>;
  /** Today's free AI per pool, the shared balance and its forecast (GET /api/credits/today), for the rail and the menu. */
  /** `fresh`: past the server's 30-second read, right after credits arrive. */
  creditsToday(fresh?: boolean): Promise<import("./types").CreditsToday>;
  referrals(): Promise<import("./types").Referrals>;
  referralInvite(code: string): Promise<import("./types").ReferralInvite>;
  /** null when signed out. Its `email` is /api/me's `email` and `emailSource` read as one (types.ts, meSchema). */
  me(): Promise<Me | null>;
  /** Change the account's settings: whether they're told when a bot has a problem (`notifyOffline`), get tips for getting their bots used (`notifyTips`), and a DM when their credits run low (`notifyCreditsLow`). */
  updateMe(patch: { preferredLocale?: import("@/i18n").Locale; notifyOffline?: boolean; notifyTips?: boolean; notifyReferrals?: boolean; notifyCreditsLow?: boolean }): Promise<Me>;
  /**
   * Tell the server the create flow's step a user with no bots yet reached (where sign-ups stop), and the start screen
   * it opened on (`/new?for=<slug>`, a known one), for operations.
   */
  createFlowStep(step: CreateFlowStep, startScreen?: string, idea?: string): Promise<void>;
  /** Tell the server the app started for the signed-in person, on `page` (it keeps the first time), for operations. */
  booted(page: AppPage): Promise<void>;
  /** Tell the server the app couldn't start or a page showed its error, signed in or not, for operations. */
  appError(report: AppErrorReport): Promise<void>;
  /** Tell the server what happened with the camelAI community card (its A/B test); Join and × close it for good. */
  communityCard(action: CommunityCardAction): Promise<void>;
  /** Record an announcement action once. A window opens only when its shown claim returns recorded: true. */
  announcement(announcement: Announcement, action: AnnouncementAction): Promise<{ recorded: boolean }>;
  paywallEvent(body: { action: PaywallAction; trigger: PaywallTrigger; product?: CreditProduct; placement?: PaywallPlacement }): Promise<void>;
  /** Email a 6-digit code to an address the person wants to add (429 with `retryAfter` when asked too often). */
  requestEmailCode(address: string): Promise<EmailCodeSent>;
  /** Confirm the latest code: its address becomes their email (`email.source` "added"). */
  confirmEmailCode(code: string): Promise<Me>;
  /** A help request for the camel bots team; again with the same `requestId`, that same request (`created: false`). */
  sendHelp(request: HelpRequest): Promise<HelpSent>;
  /**
   * Sign in with Discord, and come back to this page (lib/sign-in.ts). `agree`: the Terms' version the person agrees to
   * by signing in (only the sign-in page's button, under its line saying so). `ref`: where this sign-in came from, in
   * place of the address's own (a public bot's dashboard: `dash-<code>`).
   */
  signIn(options?: { agree?: string; referral?: string; ref?: string }): void;
  /** Count a view of the front door (`/` signed out) or a sign-in from it, and how the visit came (POST /api/front-door): never who. Never fails. */
  frontDoor(event: FrontDoorEvent, source: FrontDoorSource): void;
  /** Agree to the Terms and Privacy Policy as the dialog showed them (`version`): 409 terms_changed when they changed since. */
  agreeToTerms(version: string): Promise<Me>;
  signOut(): Promise<void>;
  guilds(): Promise<Guild[]>;
  /** camelBot, Camel's app's own Discord user (`GET /api/camel-bot`). */
  camelBot(): Promise<CamelBotProfile>;
  /** As `botId`'s own Discord app sees them, when it has one. */
  channels(guildId: string, botId?: string): Promise<Channel[]>;

  bots(): Promise<Bot[]>;
  bot(id: string): Promise<Bot>;
  createBot(input: NewBot): Promise<Bot>;
  updateBot(id: string, patch: BotPatch): Promise<Bot>;
  /** A bot's sharing (src/api/sharing.ts): its owner, editors and pending named invites (its owner's only). */
  sharing(id: string): Promise<import("./types").BotSharing>;
  /** Share it (true) or stop sharing it (false): its owner only. */
  setShared(id: string, shared: boolean): Promise<import("./types").BotSharing>;
  /** A one-use link for a Discord username, shown only now; replaces that username's pending invite. Owner only. */
  editorInviteCard(id: string, card: string): Promise<{ username: string; url: string }>;
  invite(id: string, username: string): Promise<import("./types").BotInvite>;
  cancelInvite(id: string, inviteId: string): Promise<import("./types").BotSharing>;
  /** Remove someone from a shared bot (its owner), or leave it (a collaborator, as themselves). */
  removeCollaborator(id: string, user: string): Promise<void>;
  /**
   * What would stop the editor `to` accepting now, for its owner before sending: a name clash, its app's team, a
   * recent owner change, a call, a payment. Codes only, never the editor's limits (those are theirs). 404 for someone
   * who isn't an editor.
   */
  transferCheck(id: string, to: string): Promise<import("./types").TransferProblem[]>;
  /**
   * Offer its ownership to one of its editors (`to`, their user id) for 7 days, their Discord username typed to confirm
   * (`confirm`; the bot's name for someone without one). Its owner only. 400 confirm_mismatch; 409 not_editor,
   * transfer_exists, banned, rate_limited or too_soon, 409 discord_unavailable and 503 transfers_unavailable when it
   * can't be sent (what only the editor can fix never stops it).
   */
  sendTransfer(id: string, to: string, confirm: string): Promise<import("./types").BotTransfer>;
  /** Cancel its waiting transfer (its owner). 404 when none is waiting. */
  cancelTransfer(id: string): Promise<void>;
  /** Accept the waiting transfer `transfer` (the editor it's for): the bot, theirs now. 409 transfer_ended or a problem. */
  acceptTransfer(id: string, transfer: string): Promise<Bot>;
  /** Decline the waiting transfer `transfer` (the editor it's for): it stays its owner's. */
  declineTransfer(id: string, transfer: string): Promise<void>;
  /** Who asked its manager agent for what (a shared bot): never anyone's words. */
  botActivity(id: string): Promise<import("./types").BotActivity>;
  /** Who changed what on it, newest first, 50 at a time (`cursor`: the last page's nextCursor). Its owner and editors. */
  botHistory(id: string, cursor?: string): Promise<import("./types").BotHistory>;
  invitation(token: string): Promise<import("./types").BotInvitation>;
  joinBot(token: string): Promise<import("./types").BotSharing>;
  /** Its public page and Camel's app switch, its owner's and editors' to read. */
  publicLink(id: string): Promise<import("./types").PublicLink>;
  /** Turn it on (its owner only; 409 with `why` when it can't be yet), or off: `remove` takes it out of every other server too. */
  setPublicLink(id: string, on: boolean, options?: { remove?: boolean }): Promise<import("./types").PublicLink>;
  /** A new address: the old one stops working at once. Its owner only; own apps return 409 link_fixed. */
  newPublicLinkCode(id: string): Promise<import("./types").PublicLink>;
  /** The servers it was added to through its link, newest first, 50 a page; `q` matches their names. */
  publicServers(id: string, options?: { q?: string; cursor?: string }): Promise<import("./types").PublicServers>;
  /** Take it out of one of them, and keep the link from adding it there again. */
  removePublicServer(id: string, guildId: string): Promise<void>;
  /** The public page's bot, for anyone (no sign-in): 404 `link_off` once its link is off or replaced. */
  publicBot(code: string): Promise<import("./types").PublicBot>;
  /**
   * The servers where someone signed in has a page to open for a public bot, for its dashboard (`/b/<code>/dashboard`): 401 signed out,
   * 404 `link_off` (its page is off, or no such code), 404 `pages_off`, 503 or 429 while Discord doesn't answer.
   */
  publicDashboard(code: string): Promise<import("./types").PublicDashboard>;
  publicBotText(code: string, kind: import("./types").PublicTextKind): Promise<import("./types").PublicBotText>;
  /** Save plain text, or restore the ready-made text with null (owner only). */
  setPublicText(id: string, kind: import("./types").PublicTextKind, text: string | null): Promise<import("./types").PublicLink>;
  reportPublicBot(code: string, report: { reason: import("./types").PublicReportReason; detail?: string; page?: "about" | import("./types").PublicTextKind }): Promise<void>;
  webhooks(id: string): Promise<Array<{ name: string; url: string }>>;
  rotateWebhook(id: string, name: string): Promise<{ name: string; url: string }>;
  /** Its safety limits (@shared/safety-limits), for this bot alone: all at the defaults sets it back on them. */
  setSafetyLimits(id: string, limits: SafetyLimits): Promise<Bot>;
  deleteBot(id: string): Promise<void>;
  /** A new bot's idea, from a link (`/new?idea=<id>`). */
  templateStart(id: string): Promise<TemplateStart>;
  startTemplate(id: string, input: StartTemplate): Promise<TemplateStarted>;
  idea(id: string): Promise<Idea>;
  /** Make the idea's bot, once: again, the bot made the first time (`created: false`). */
  startIdea(id: string, input: StartIdea): Promise<IdeaStarted>;

  files(id: string): Promise<BotFile[]>;
  file(id: string, path: string): Promise<string>;
  check(id: string): Promise<CheckResult>;

  /** Run one event in the bot's test channel (its saved code): the run, once it ends. */
  preview(id: string, request: PreviewRequest): Promise<PreviewRun>;
  /** The test channel's runs written after `after` (a rev); with `wait`, waits a while for one (until `signal` aborts). */
  previewRuns(id: string, after: number, options?: { wait?: boolean; signal?: AbortSignal }): Promise<PreviewRuns>;
  /** A voice's preview: `text` (else a line with the bot's name) said in `voice`, as audio (429 voice_preview_limit past 30 an hour). */
  previewVoice(id: string, voice: string, text?: string): Promise<Blob>;
  resetPreview(id: string): Promise<void>;
  /** A file for the test channel, to attach to a message there; `voiceSeconds` makes it a voice message. */
  uploadPreviewFile(id: string, file: Blob, options: { name: string; voiceSeconds?: number }): Promise<PreviewFile>;
  /** A file for the next message to camel-builder (20 MB at most): saved in its workspace, named in the message by path. */
  uploadBuilderFile(file: Blob, options: { name: string }): Promise<BuilderFile>;
  /** A short-lived browser session token for HyperWrite Autocomplete in the camel-builder composer. */
  autocompleteSession(): Promise<AutocompleteSession>;
  /** What a recording (a WAV) says; nothing is kept. */
  dictate(audio: Blob, options: { signal: AbortSignal }): Promise<Dictation>;
  /** The bot's test data: its tables; and what one SELECT finds in it (nothing is changed). */
  previewData(id: string): Promise<PreviewTables>;
  queryPreviewData(id: string, sql: string): Promise<PreviewQueryResult>;
  /** The schedules and alarms the bot set in its test channel (its manifest's are in `check`). */
  previewSchedules(id: string): Promise<PreviewSchedule[]>;
  /** Which server the test channel copies, and the servers the person could pick (docs/test-server-copy.md). */
  previewServer(id: string): Promise<PreviewServer>;
  /** Copy this server (one the bot's app is in: else 409 not_added), or the made-up server (null). */
  setPreviewServer(id: string, guild: string | null): Promise<PreviewServer>;
  /** What happened in the test channel's server picker, for the team's counts: it opened, or Add camelBot was clicked. */
  previewServerEvent(id: string, kind: "picker_opened" | "picker_add_clicked"): Promise<void>;

  versions(id: string): Promise<Version[]>;
  /** A version's files, as released (404 source_not_recorded for versions released before code was kept). */
  versionFiles(id: string, version: number): Promise<BotFile[]>;
  versionFile(id: string, version: number, path: string): Promise<string>;
  /** A zip of the version's files. */
  versionDownloadUrl(id: string, version: number): string;
  /** Releases a version, or bundles the draft into a new one when none is given; `label` names it ("1.1"). */
  release(id: string, version?: number, label?: string): Promise<Version>;
  /** Gives a version a label ("1.1"), or takes it off (null): 409 label_taken when another version has it. */
  labelVersion(id: string, version: number, label: string | null): Promise<Version>;
  /** Releases a new version made from `version`'s code, which becomes the builder's code too. */
  rollback(id: string, version: number): Promise<Version>;

  /** Discord's screen that adds the bot to a server picked there (its channel is picked here after); `guildId`: only that server, one picked here. */
  installUrl(id: string, guildId?: string, testSettings?: string[]): Promise<string>;
  /** What adding it asks next: whether it needs a text channel, and how people use it in a voice call. */
  nextSteps(id: string): Promise<NextSteps>;
  /** Its hello as the success screen offers it now, at its first go-live; null when there's none to offer. */
  hello(id: string): Promise<HelloDraft | null>;
  /** What happened to its hello's offer; `post` posts it now as the bot (409 cannot_post, saying why; 409 no_offer when none is open). Its link, for a post. */
  helloAction(id: string, action: HelloAction): Promise<string | null>;
  /** What publishing now would release. */
  changes(id: string): Promise<BotChanges>;
  /** Where messages can't reach it (a bot under its own app). */
  reach(id: string): Promise<BotReach>;
  /** Its look in its servers on Camel's app, and whose look each of them shows. */
  serverProfile(id: string): Promise<ServerProfile>;
  /** Change its look (fields left out stay), or remove it (null). */
  saveServerProfile(id: string, patch: ProfilePatch | null): Promise<ServerProfile>;
  /**
   * Show its "Made with camelAI" line, or take it off (paid credits): off is free on up to 5 bots with camelBot Plus,
   * else 100 credits every 30 days, the first now (402 credits_short when there aren't enough); 503
   * credits_unavailable while they're off. `expect`: the price the page showed for off (the bot's `madeWith.price`); another price
   * now is 409 price_changed, with nothing charged.
   */
  setMadeWith(id: string, shown: boolean, expect?: 0 | 100): Promise<Bot>;
  /** Owner-managed bot defaults, or overrides for one of its servers. */
  /** The pages this viewer can open in a server or the preview (GET /api/bots/:id/pages; docs/design/pages.md §4). */
  botPages(id: string, scope: PageScope): Promise<BotPageSummary[]>;
  /** One page, pruned for the viewer (GET /api/bots/:id/pages/:page). */
  botPage(id: string, page: string, scope: PageScope): Promise<BotPageView>;
  /** Data results, one per fetch, each ok or its own error (POST /api/bots/:id/pages/data). */
  botPageData(id: string, request: PageDataRequest): Promise<PageDataResult[]>;
  /** Calls a page's method once (POST /api/bots/:id/pages/call); a repeat of the same `id` answers the first call. */
  botPageCall(id: string, request: PageCallRequest): Promise<PageCallResponse>;
  botConfig(id: string, preview?: boolean, guild?: string | null): Promise<BotConfigView>;
  setBotConfig(id: string, patch: ConfigPatch, preview?: boolean, guild?: string | null): Promise<BotConfigView>;
  /**
   * Its bot-wide test settings the live bot doesn't use, against the live version's settings (Configuration's offer):
   * none before its first publish, or while the live version has no settings.
   */
  testSettings(id: string): Promise<TestSetting[]>;
  /**
   * Copies those test settings to the live bot, bot-wide, with the values the person saw (the offer's `value`): the live
   * bot-wide settings after. 409 config_conflict, nothing copied, when one is no longer offered or its test value has
   * changed since (read the offer again); 409 not_published before its first publish.
   */
  copyTestSettings(id: string, settings: Array<Pick<TestSetting, "key" | "value">>): Promise<BotConfigView>;
  /**
   * The bots in a server whose settings for it the person may change: all of them when they manage it (owner,
   * Administrator or Manage Server), else their own (403 not_a_manager when none; 503 when Discord can't say).
   */
  serverBots(guildId: string): Promise<ServerBots>;
  /** A bot's settings for one server: its server fields only, for its owner or the server's managers. */
  serverBotSettings(guildId: string, botId: string): Promise<BotConfigView>;
  setServerBotSettings(guildId: string, botId: string, patch: ConfigPatch): Promise<BotConfigView>;
  /**
   * A server's channels and roles for a bot's channel and role settings, as its Discord app sees them: for the server's
   * managers, and its owner while a member there (403 not_in_server: an id can still be pasted, checked on save).
   */
  serverBotChannels(guildId: string, botId: string): Promise<ConfigChannel[]>;
  /**
   * A page's channel field that takes threads: the server's active threads, each with its channel (`parent`), only under
   * channels `serverBotChannels` lists. The same rights as `serverBotChannels`, and the same 403 not_in_server.
   */
  serverBotThreads(guildId: string, botId: string): Promise<ConfigThread[]>;
  serverBotRoles(guildId: string, botId: string): Promise<ConfigRole[]>;
  /** The test server's channels and roles, for the Preview settings' pickers, and (kit 3) its people for a page's member field. */
  previewConfigTargets(botId: string): Promise<ConfigTargets>;
  /**
   * A page's member field (kit 3): the server's people whose names start with `q` (1 to 100 characters), at most 25,
   * through Discord's member search. The same rights as `serverBotChannels`, and the same 403 not_in_server.
   */
  serverBotMembers(guildId: string, botId: string, q: string): Promise<ServerMember[]>;
  /**
   * A page's emoji field (kit 4): the server's own emojis, as the bot's Discord app sees them. The same rights as
   * `serverBotRoles` (its managers), and the same 403 not_in_server.
   */
  serverBotEmojis(guildId: string, botId: string): Promise<ServerEmoji[]>;
  /**
   * Kit 5, a page's picture field (spec-pictures.md, "The route"): the server's pictures for this bot, newest first,
   * with fresh signed links, and how many of its 50 are used (`preview`: the owner's test server's). The server's
   * managers, the bot's owner and editors; 503 pictures_off while uploads are off.
   */
  serverBotPictures(guildId: string, botId: string, preview: boolean): Promise<PagePictureList>;
  /**
   * Upload one picture (a PNG, JPEG, WebP or GIF of 10 MB at most, the raw bytes): the server redraws and checks it, and
   * answers with its id and a signed link, or says why not (400 with words, 429, 503). `onProgress`: how much of it
   * has gone, from 0 to 1.
   */
  uploadServerBotPicture(guildId: string, botId: string, picture: Blob, options: { preview: boolean; onProgress?: (fraction: number) => void }): Promise<PagePicture>;
  /** Remove one of the server's pictures: its file is deleted at once; messages already posted keep it. */
  removeServerBotPicture(guildId: string, botId: string, id: string, preview: boolean): Promise<void>;
  /** Its secrets (ctx.secrets): names only. */
  botSecrets(id: string): Promise<BotSecrets>;
  botSecretAsk(id: string, name: string): Promise<SecretAsk>;
  /** Add a secret, or give it a new value (400 invalid_name or invalid_value; 409 too_many). */
  setBotSecret(id: string, name: string, value: string | undefined, hosts?: string[], inBody?: boolean): Promise<BotSecret>;
  removeBotSecret(id: string, name: string): Promise<void>;
  /** In a channel, or (`channelId` "all") every channel of the server, made later too, in place of its channels there. */
  bind(id: string, guildId: string, channelId: string): Promise<Bot>;
  /** Out of a channel, or (`channelId` "all") out of the server where it hears every channel. */
  unbind(id: string, guildId: string, channelId: string): Promise<void>;

  /** Newest first; `hideIgnored` leaves out what the bot ignored (an older server ignores it and returns everything). */
  events(id: string, cursor?: string, options?: { hideIgnored?: boolean }): Promise<EventPage>;
  logs(id: string, cursor?: string): Promise<Page<LogLine>>;
  /** Streams the bot's events and logs; returns the unsubscribe. */
  live(id: string, onMessage: (message: LiveMessage) => void): () => void;
  exportUrl(id: string): string;

  /** The person's camel-builder chat (`/api/builder/chat`), about all their bots. */
  builder(): Promise<BuilderChat>;
  /** The chat's agent and the bot it has open (`GET /api/builder`); nothing is made by asking. */
  builderState(): Promise<BuilderState>;
  /** Today's camel-builder budget, and what the builder and the previews' AI spent of it (`GET /api/builder/budget`). */
  builderBudget(): Promise<BuilderBudget>;
  /** A bot token camel-builder asked for (the url input at /connect/<id>). */
  tokenRequest(id: string): Promise<TokenRequest>;
  /** Adds the token: connects (or re-tokens) the app, and answers camel-builder's call when the server can. */
  submitTokenRequest(id: string, token: string): Promise<TokenRequestAnswer>;
  /** request_client_secret's request, and the secret pasted for it (the server answers camel-builder's call). */
  secretRequest(id: string): Promise<SecretRequest>;
  submitSecretRequest(id: string, secret: string): Promise<TokenRequestAnswer>;
  /** Stop only a manager brief sent by this user, preserving other people's queued work. */
  stopManagerBrief(briefId: string): Promise<void>;
  managerBrief(briefId: string): Promise<ManagerBriefState>;

  /** Bring your own Discord app: tokens go in, never come out. */
  apps(): Promise<DiscordApp[]>;
  app(appId: string): Promise<DiscordApp>;
  checkAppToken(token: string): Promise<AppCheck>;
  connectApp(token: string): Promise<DiscordApp>;
  replaceAppToken(appId: string, token: string): Promise<DiscordApp>;
  updateApp(appId: string, patch: AppPatch): Promise<DiscordApp>;
  refreshApp(appId: string): Promise<DiscordApp>;
  enableMessageContent(appId: string): Promise<DiscordApp>;
  /** Switch the Server Members intent on, as the portal's switch does (the app does it with its own token). */
  enableServerMembers(appId: string): Promise<DiscordApp>;
  /** Its client secret (checked with Discord), or null to remove it. */
  setAppClientSecret(appId: string, secret: string | null): Promise<DiscordApp>;
  /** The servers the app's bot is in now. */
  appGuilds(appId: string): Promise<AppGuild[]>;
  /** The link that adds the app's bot to a server (preselected when given). */
  appInstallUrl(app: DiscordApp, guildId?: string): Promise<string>;
  disconnectApp(appId: string): Promise<void>;
  /** Run the bot under one of the user's apps, or back under camel bots (null). */
  setBotApp(botId: string, appId: string | null): Promise<Bot>;

  /** The team's dashboard (`/ops`, GET /api/ops/:tool): 403 not_team for anyone off the team. */
  ops: {
    creators(): Promise<import("./types").OpsCreators>;
    users(): Promise<OpsUser[]>;
    bots(): Promise<OpsBot[]>;
    signupsDaily(days: number): Promise<OpsSignup[]>;
    eventsHourly(range: OpsRange): Promise<OpsHour[]>;
    findings(days: number): Promise<OpsFinding[]>;
    health(): Promise<OpsHealth>;
    /** Growth by UTC day, the last `days` (1 to 365). */
    daily(days: number): Promise<OpsDay[]>;
    /** The Discord servers our apps are in, one row each: size, language, kind, our apps and bots there. */
    servers(): Promise<OpsServer[]>;
    /** What published bots do (`bot_insights`): all of them, or one category, or only those that need a look. */
    botInsights(filter?: { category?: string; risk?: "review" }): Promise<OpsBotInsights>;
    /** Test channels that copy a real server (`test_servers`), outside the team, the last `days` UTC days (1 to 365): runs, what they caught, camel-builder's card and the web picker. */
    testServers(days: number): Promise<import("./types").OpsTestServers>;
    /** Do people come back: outside sign-ups by week, the last `weeks` (1 to 12), and how many came back each week since. */
    cohorts(weeks: number): Promise<OpsCohort[]>;
    /** Who is active, by UTC day, the last `days` (1 to 90): builders and bots that day, in 7 and in 30 days, and the 7 days' new, returning, back and lost. */
    actives(days: number): Promise<OpsActiveDay[]>;
    /** Do bots stay in use: outside bots by the week they first went live, the last `weeks` (1 to 12), and how many were used each week since. */
    botCohorts(weeks: number): Promise<OpsBotCohort[]>;
    /** What AI cost the last `days` UTC days (1 to 90), by what it went to, who and which bots; `team`: the team's accounts counted in too. */
    spend(days: number, team: boolean): Promise<OpsSpend>;
    /** What paid credits sold and cost the last `days` UTC days (1 to 90): sales, refunds, plans, buyers, paid AI spend, balances. */
    money(days: number): Promise<OpsMoney>;
    /** camel-builder's issue reports of the last `days` (1 to 30), newest first: the tool's one-line summary, never more. */
    reports(days: number): Promise<OpsReport[]>;
    /** What blocked outside builders the last `days` UTC days (1 to 14): per person, per day, and the bots that failed. */
    blockers(days: number): Promise<OpsBlockers>;
    /** The same days' counts alone, for a chart (`blockers?parts=days`): no people, no bots. */
    blockerDays(days: number): Promise<OpsBlockerDay[]>;
    /** The alert-triage agent's view: its state, each problem with its issue and next step, and the themes (`summary.mode` off_on_this_node where it is off). */
    triage(): Promise<OpsTriage>;
    /** One problem or theme in full, by its key: its issue as last written, occurrences, findings, errors and the requesters' reports. 404 triage_off where it is off. */
    triageProblem(key: string): Promise<OpsTriageProblem>;
  };
}
