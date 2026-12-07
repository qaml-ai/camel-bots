import type { z } from "zod";
import type { BotConfigView, ConfigPatch, TestSetting } from "@shared/bot-config";
import type { meSchema as productionMeSchema } from "./fixtures/me-8654006";
import type { components } from "./openapi.gen";
import type { botPageSummarySchema, botPageViewSchema, PageCallRequest, PageDataRequest, pageDataResultSchema, pagePictureListSchema, pagePictureSchema } from "./pages";
import type { Announcement, AnnouncementAction } from "@shared/announcements";
import type { AppPage } from "@shared/app-start";
import type {
  creatorMeSchema, creatorCodeCheckSchema, creditsTodaySchema, referralInviteSchema, ApplyCreator, AddCreatorVideo, OpsCreator,
  activitySchema, autocompleteSessionSchema, botHistorySchema, botSharingSchema, botTransferSchema, transferCheckSchema, appCheckSchema, AppErrorReport, CommunityCardAction, appGuildSchema, AppPatch, discordAppSchema, botFileSchema, botSchema, BotPatch, SafetyLimits, builderBudgetSchema, builderFileSchema, builderSessionSchema, builderStateSchema, channelSchema, checkSchema, emailCodeSentSchema, fileContentSchema, guildSchema, nextStepsSchema, helloSchema, helloResultSchema, HelloAction, HelpRequest, helpSentSchema, logSchema, camelBotSchema,
  botChangesSchema, testSettingsSchema, templateStartSchema, templateStartedSchema, ideaSchema, ideaStartedSchema, meSchema, NewBot, StartIdea, PreviewRequest, previewFileSchema, previewQueryResultSchema, previewRunSchema, previewTablesSchema, previewRunsSchema, previewScheduleSchema, ProfilePatch, serverBotsSchema, serverIdentitySchema, serverProfileSchema, botSecretSchema, botSecretsSchema, secretAskSchema, tokenRequestAnswerSchema, tokenRequestSchema, versionSchema, previewServerSchema,
} from "./types";

/**
 * Compile-time proof that the app and the server agree: every response the server describes in openapi.json
 * (`npm run gen:api` regenerates openapi.gen.ts) parses with the app's schemas, and every request the app sends is
 * one the server takes. A change on either side that breaks this fails `npm run typecheck`.
 */
type S = components["schemas"];
type Fits<Server, App> = [Server] extends [App] ? true : false;
type Check<T extends true> = T;

export type Contract = [
  Check<Fits<S["CreatorMe"], z.input<typeof creatorMeSchema>>>,
  Check<Fits<S["CreatorCodeCheck"], z.input<typeof creatorCodeCheckSchema>>>,
  Check<Fits<S["ReferralInvite"], z.input<typeof referralInviteSchema>>>,
  Check<Fits<ApplyCreator, S["ApplyCreator"]>>,
  Check<Fits<AddCreatorVideo, S["AddCreatorVideo"]>>,
  Check<Fits<OpsCreator, S["OpsCreator"]>>,
  Check<Fits<S["Me"], z.input<typeof meSchema>>>,
  Check<Fits<S["CreditsToday"], z.input<typeof creditsTodaySchema>>>,
  // A page loaded before emailSource (8654006) reads /api/me until it is reloaded: what the server says still fits it.
  Check<Fits<S["Me"], z.input<typeof productionMeSchema>>>,
  Check<Fits<S["Guild"], z.input<typeof guildSchema>>>,
  Check<Fits<S["CamelBot"], z.input<typeof camelBotSchema>>>,
  Check<Fits<S["Channel"], z.input<typeof channelSchema>>>,
  Check<Fits<S["NextSteps"], z.input<typeof nextStepsSchema>>>,
  Check<Fits<S["Hello"], z.input<typeof helloSchema>>>,
  Check<Fits<S["HelloResult"], z.input<typeof helloResultSchema>>>,
  Check<Fits<{ action: HelloAction }, S["HelloEvent"]>>,
  Check<Fits<S["Bot"], z.input<typeof botSchema>>>,
  Check<Fits<S["BotHistory"], z.input<typeof botHistorySchema>>>,
  // Transferring a bot's ownership (src/api/bot-transfers.ts): its sharing's waiting transfer, the send and the answers.
  Check<Fits<S["BotSharing"], z.input<typeof botSharingSchema>>>,
  Check<Fits<S["BotTransfer"], z.input<typeof botTransferSchema>>>,
  Check<Fits<S["TransferCheck"], z.input<typeof transferCheckSchema>>>,
  Check<Fits<S["SentTransfer"], { transfer: z.input<typeof botTransferSchema> }>>,
  Check<Fits<S["AcceptedTransfer"], { bot: z.input<typeof botSchema> }>>,
  Check<Fits<{ to: string; confirm: string }, S["SendTransfer"]>>,
  Check<Fits<{ id: string }, S["AnswerTransfer"]>>,
  Check<Fits<S["FileEntry"], z.input<typeof botFileSchema>>>,
  Check<Fits<S["FileContent"], z.input<typeof fileContentSchema>>>,
  Check<Fits<S["CheckResult"], z.input<typeof checkSchema>>>,
  Check<Fits<S["PreviewRun"], z.input<typeof previewRunSchema>>>,
  Check<Fits<S["PreviewRuns"], z.input<typeof previewRunsSchema>>>,
  Check<Fits<S["PreviewSchedule"], z.input<typeof previewScheduleSchema>>>,
  Check<Fits<S["PreviewServer"], z.input<typeof previewServerSchema>>>,
  Check<Fits<{ guild: string | null }, S["SetPreviewServer"]>>,
  Check<Fits<S["PreviewFile"], z.input<typeof previewFileSchema>>>,
  Check<Fits<S["BuilderFile"], z.input<typeof builderFileSchema>>>,
  Check<Fits<S["PreviewTables"], z.input<typeof previewTablesSchema>>>,
  Check<Fits<S["PreviewQueryResult"], z.input<typeof previewQueryResultSchema>>>,
  Check<Fits<S["Version"], z.input<typeof versionSchema>>>,
  Check<Fits<S["BotEvent"], z.input<typeof activitySchema>>>,
  Check<Fits<S["BotLog"], z.input<typeof logSchema>>>,
  Check<Fits<S["BuilderSession"], z.input<typeof builderSessionSchema>>>,
  Check<Fits<S["AutocompleteSession"], z.input<typeof autocompleteSessionSchema>>>,
  Check<Fits<S["BuilderState"], z.input<typeof builderStateSchema>>>,
  Check<Fits<S["BuilderBudget"], z.input<typeof builderBudgetSchema>>>,
  Check<Fits<S["DiscordApp"], z.input<typeof discordAppSchema>>>,
  Check<Fits<S["AppCheck"], z.input<typeof appCheckSchema>>>,
  Check<Fits<S["AppGuild"], z.input<typeof appGuildSchema>>>,
  Check<Fits<S["TokenRequest"], z.input<typeof tokenRequestSchema>>>,
  Check<Fits<S["TokenAdded"], z.input<typeof tokenRequestAnswerSchema>>>,
  Check<Fits<S["TemplateStart"], z.input<typeof templateStartSchema>>>,
  Check<Fits<S["TemplateStarted"], z.input<typeof templateStartedSchema>>>,
  Check<Fits<Parameters<import("./contract").Api["startTemplate"]>[1], S["StartTemplate"]>>,
  Check<Fits<S["Idea"], z.input<typeof ideaSchema>>>,
  Check<Fits<S["IdeaStarted"], z.input<typeof ideaStartedSchema>>>,
  Check<Fits<S["ServerProfile"], z.input<typeof serverProfileSchema>>>,
  Check<Fits<S["BotConfig"], BotConfigView>>,
  Check<Fits<ConfigPatch, S["SetBotConfig"]>>,
  // The test settings a first publish offers (in the changes), and Configuration's offer and copy after it.
  Check<Fits<S["BotChanges"], z.input<typeof botChangesSchema>>>,
  Check<Fits<S["TestSettings"], z.input<typeof testSettingsSchema>>>,
  Check<Fits<{ settings: Array<Pick<TestSetting, "key" | "value">> }, S["CopyTestSettings"]>>,
  Check<Fits<S["ServerBots"], z.input<typeof serverBotsSchema>>>,
  Check<Fits<S["PageSummary"], z.input<typeof botPageSummarySchema>>>,
  // Kit 5's pictures: the page view's switch and host, a fetch's picture links, an upload's and a list's answers.
  Check<Fits<Pick<S["PageView"], "pictures" | "pictureHost">, Pick<z.input<typeof botPageViewSchema>, "pictures" | "pictureHost">>>,
  Check<Fits<Extract<S["PageDataResult"], { ok: true }>["pictures"], Extract<z.input<typeof pageDataResultSchema>, { ok: true }>["pictures"]>>,
  Check<Fits<S["PictureUpload"], z.input<typeof pagePictureSchema>>>,
  Check<Fits<S["PictureList"], z.input<typeof pagePictureListSchema>>>,
  Check<Fits<S["BotSecret"], z.input<typeof botSecretSchema>>>,
  Check<Fits<S["BotSecrets"], z.input<typeof botSecretsSchema>>>,
  Check<Fits<S["SecretAsk"], z.input<typeof secretAskSchema>>>,
  Check<Fits<{ value?: string; hosts?: string[]; inBody?: boolean }, S["SetBotSecret"]>>,
  Check<Fits<S["ServerIdentity"], z.input<typeof serverIdentitySchema>>>,
  Check<Fits<S["EmailCodeSent"], z.input<typeof emailCodeSentSchema>>>,
  Check<Fits<S["HelpSent"], z.input<typeof helpSentSchema>>>,
  // Requests.
  Check<Fits<Parameters<import("./contract").Api["paywallEvent"]>[0], S["PaywallEvent"]>>,
  Check<Fits<AppPatch, S["UpdateApp"]>>,
  Check<Fits<{ token: string }, S["AppToken"]>>,
  Check<Fits<{ appId: string | null }, S["SetBotApp"]>>,
  Check<Fits<{ shown: boolean }, S["SetMadeWith"]>>,
  Check<Fits<PreviewRequest, S["PreviewRequest"]>>,
  Check<Fits<NewBot, S["CreateBot"]>>,
  Check<Fits<BotPatch, S["UpdateBot"]>>,
  Check<Fits<SafetyLimits, S["SafetyLimitsInput"]>>,
  Check<Fits<StartIdea, S["StartIdea"]>>,
  Check<Fits<ProfilePatch, S["UpdateBotProfile"]>>,
  Check<Fits<HelpRequest, S["HelpRequest"]>>,
  Check<Fits<{ address: string }, S["EmailCodeRequest"]>>,
  Check<Fits<{ action: CommunityCardAction }, S["CommunityCardEvent"]>>,
  Check<Fits<{ announcement: Announcement; action: AnnouncementAction }, S["AnnouncementEvent"]>>,
  Check<Fits<{ code: string }, S["EmailConfirm"]>>,
  Check<Fits<{ version: string }, S["AgreeToTerms"]>>,
  Check<Fits<{ page: AppPage }, S["AppBooted"]>>,
  Check<Fits<AppErrorReport, S["AppError"]>>,
  Check<Fits<PageDataRequest, S["PageDataInput"]>>,
  Check<Fits<PageCallRequest, S["PageCallInput"]>>,
];
