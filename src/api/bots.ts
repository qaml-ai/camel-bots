import { hasTransferSchema } from "../app/transfer-schema.ts";
import { PreviewServerCommands, previewServerManifest } from "../app/preview-server-commands.ts";
import { otherServerSql } from "./other-servers.ts";
import { BotConfig, configGuilds, copyKeys, liveConfigDeclaration, previewConfigScope, testSettings, testSettingsAreLive, type ConfigEdit } from "../app/bot-config.ts";
import { CONFIG_CHANNEL_KINDS, configValueProblem, isPickerField, isServerField, pickedIds, type ConfigChannelKind, type ConfigOverrides, type ConfigPatch, type ConfigSchema } from "../shared/bot-config.ts";
import { createHash, randomBytes } from "node:crypto";
import { forgetTestServerBot } from "../app/test-server-counts.ts";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { diffFiles, healDiffReason } from "../ops/heal-verdict.ts";
import { retrying, transaction, type Db, type Sql } from "../db.ts";
import type { AgentEvent, Attachment, AuditAction, BotEvent, BotManifest, BotModal, ChannelInfo, ChannelKind, CommandEvent, EventOutcome, HandlerName, ModalField, ModalOption, Resolved, Snowflake, ToolEvent } from "../types.ts";
import { COMMAND_PERMISSIONS } from "../types.ts";
import {
  ALL_CHANNELS, AppError, AppUnavailable, BotChatBreaker, MoveIncomplete, bindBot, moveBot, releaseBot, removeBot, saveBotProfile, unbindBot, BindingConflict, DiscordApiError, ManifestError,
  DiscordHeldError, DiscordTimeoutError, RateLimitedError, ServerProfiles, THREAD_TYPES, TOKEN_IN_PUBLIC_TEXT, botPermissions, grantUrl, containsToken, discordMessage, knownNameRefusal, newNameRefusal, parseEmoji, parseImage, pictureUrl, sharedAppPermissions,
  type AppProfileInput, type ProfileInput, type AppRecord, type DiscordAdmin, type DiscordRest, type MadeWithRemoval, type PgBotDirectory,
} from "../discord/index.ts";
import { bundleBot, BundleError, BUNDLE_LIMITS, codeOf, loadScript, typecheck, type Builds, type CodeExecutor } from "../runtime/index.ts";
import type { BuildsLike } from "../runtime/build.ts";
import { lookupChannel, lookupRefused } from "../discord/channel-lookups.ts";
import { liveTransfer, type TransferSummary } from "./bot-transfers.ts";
import { AgentRefusedError, type PreviewTurn } from "../app/agents.ts";
import type { Dispatched, Dispatcher, PreviewQueryResult } from "../app/dispatcher.ts";
import { PREVIEW_EVERYONE, PREVIEW_ROLES, messageContentOn, previewMentionsBot, type PreviewAction } from "../app/preview.ts";
import { Webhooks, webhookEvent, webhookName } from "../app/webhooks.ts";
import { PreviewSchedules, type PreviewSchedule } from "../app/preview-schedules.ts";
import { copyPermissions, previewCopySelection, type ServerCopy, type ServerCopies } from "../app/server-copy.ts";
import { PreviewServer } from "../app/preview-server.ts";
import { PREVIEW_FILE_LIMITS, type PreviewFile, type PreviewFiles } from "../app/preview-files.ts";
import type { Versions } from "../app/versions.ts";
import { deleteBotVersionBlobs, getVersionBlobStore, loadVersionBlob, loadVersionPages } from "../app/version-blobs.ts";
import { SECRET_LIMITS, SecretError, type BotSecrets, type SecretListing } from "../app/bot-secrets.ts";
import { activityChecklist, appHealth, avatarUrl } from "./apps.ts";
import { CamelBot } from "./camel-bot.ts";
import { LIVE_REF, MAIN_REF, reach, versionRef, type CamelFsDiffResponse, type Draft, type Drafts } from "./drafts.ts";
import { botHistory, fromTo, recordChange, type BotChangeKind } from "./bot-changes.ts";
import type { BotImageAssets } from "./image-assets.ts";
import { assertBotNotBanned } from "../app/bans.ts";
import { validateVoice } from "./voice-library.ts";
import { ApiError, badRequest, notFound, tooMany } from "./http.ts";
import { camelLookingName, PUBLIC_RESERVED_NAMES, PUBLIC_NAME_RESERVED } from "./public-links.ts";
import { OWN_APP_PUBLIC_NAME_RESERVED } from "../shared/known-names.ts";
import { lockPublicBot, publicStorageProblem } from "../discord/public-consent.ts";
import { RAN_PAST, migrationStepsProblem, stepsFor, stepsOf, stepsRow, type StepsRole } from "../app/migration-steps.ts";
import type { CommandWorkLane } from "../discord/command-work.ts";
import { botAccess, ownerOnly, workedBy, type BotRole } from "./sharing.ts";
import { MadeWithCreditsShort, MadeWithPriceChanged, type MadeWithOff, type MadeWithPrice, type MadeWithView } from "../app/made-with-off.ts";
import { labelProblem } from "../shared/version-label.ts";
import { helloChannelOf } from "./first-users.ts";
import { DEFAULT_VOICE, VOICE_LIST, VOICE_PREVIEW_LIMITS, botVoice, previewLine } from "../shared/voices.ts";
import { raisedText, safetyLimitsChanged, safetyLimitsFrom, safetyLimitsProblem, type SafetyLimits } from "../shared/safety-limits.ts";
import { needsChannel, readsChannels, voiceUse, type StepsManifest, type VoiceUse } from "../shared/next-steps.ts";
import { PreviewRuns, previewMessageChannel, type PreviewActor, type PreviewRun, type PreviewRunRequest } from "../app/preview-runs.ts";
import { BOT_ID_SHAPE, isNameFrom, nameFromApp, nameFromWords, uniqueName } from "./names.ts";
import { ExportTooLarge, exportBotData } from "../app/export.ts";
import { AUDIT_ACTIONS, COMMAND_PERMISSION_BITS, memberPermissions, notAddedChannel } from "../discord/manage.ts";
import { bindChannels, DM_CHATS_SQL } from "../discord/pg-directory.ts";
import { commandPath, fileTypeFits, findCommand, mergeServerCommands, missingPermissions } from "../discord/commands.ts";
import { commandModal, type ModalValues } from "../discord/modals.ts";
import { channelPermissions, missingIn, voiceMissing, type RawOverwrite, type RawRole } from "../discord/reach.ts";
import { Permissions, avatarUrl as discordAvatar, isObfuscated } from "../discord/api.ts";
import { SMALL_ACTIVITY_GUILD, type AppClient } from "../discord/apps.ts";
import { opsEvent } from "../ops/events.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { resumeSchedules } from "../ops/schedule-pauses.ts";
import { deleteBotEventHistory } from "../ops/event-rollup.ts";
import { keepDeletedBot } from "../ops/activity.ts";
import { USAGE_SQL } from "../ops/queries.ts";
import { joinOptions, namedBy } from "../app/voice-options.ts";
import type { VoiceCalls } from "../app/voice.ts";
import { HostError, addressedOnly, isSnowflake, userInstallUrl } from "../discord/index.ts";
import { zip } from "./zip.ts";
import { manifestTwitch, previewTwitchEvent, twitchLogin } from "../app/twitch.ts";
import { lockLiveBots, TierLimitError, type TierGates } from "../app/tier-gates.ts";
import { compilePages, customPagePaths, hasCustomPageForOthers, isGeneratedPage } from "./pages.ts";
import { previewPage, type PreviewUiInput } from "./preview-ui.ts";
import { uiWarnings, type PageRights } from "../shared/bot-ui.ts";
import type { PageTree } from "../shared/pages/tree.ts";
import { sizeProblems } from "../templates/assemble.ts";
import { draftSchema, liveSchemaWarnings, schemaCandidates } from "./draft-lint.ts";

export const ENTRY = "bot.ts";
/** The manifest's capabilities, which its owner approves by publishing (src/discord/manage.ts). */
export const CAPABILITIES = ["channels", "history", "moderation", "roles", "messages", "manageChannels", "manageRoles", "reactions", "members", "presence", "edits", "voice", "boosts", "audit", "invites", "listen", "speak", "playAudio", "recordVoice", "joinServers", "mentionEveryone", "mentionRoles", "moveMembers", "robloxRanks", "erlcCommands", "manageExpressions", "pins", "scheduledEvents", "manageEvents"] as const;
/** A preview's event happens here: no guild or channel of Discord's, but ids that read like Discord's. */
export const PREVIEW_GUILD = "100000000000000000";
/** What preview_data and reset_test_data answer when asked for a server's or the shared database of a bot with one database. */
export const NOT_SERVER_STORAGE = "This bot has one database (its manifest has no storage: \"server\"): leave out server and shared";
export const PREVIEW_CHANNEL = "100000000000000001";
/** The test channel's other channel, to try what a bot does across channels. */
export const PREVIEW_CHANNELS = Object.freeze({ try: PREVIEW_CHANNEL, general: "100000000000000002" });
/** People who aren't the bot's owner, to talk to it as: ids that read like Discord's. */
/** The test server's voice channels, which a preview's voice events are in: ids that read like Discord's. */
export const PREVIEW_VOICE = Object.freeze({ lounge: "100000000000000003", games: "100000000000000004" });
export const PREVIEW_PEOPLE = Object.freeze({ alex: { id: "200000000000000101", name: "Alex" }, sam: { id: "200000000000000102", name: "Sam" } });
/**
 * Who a preview's pages are looked at as. The test server is the owner's and nobody else in it has a permission (Alex
 * and Sam are plain members), so its admin is the owner themself, with an admin's narrower rights; its member is Sam.
 * camel-builder's page check (`previewUi`) and the owner's "View as" (the page routes' `as`) both ask here.
 */
export function previewPageViewer(rights: PageRights, owner: { id: string; name: string }): { id: string; name: string } {
  return rights === "member" ? PREVIEW_PEOPLE.sam : owner;
}
/** The same people for preview pickers, checks and mention names, including the person trying the bot. */
export function previewPagePeople(owner: { id: string; name: string; username?: string | null; avatarUrl?: string | null }): ConfigMember[] {
  return [{ id: owner.id, name: owner.name, username: owner.username ?? owner.name, avatar: owner.avatarUrl ?? null },
    ...Object.values(PREVIEW_PEOPLE).map(person => ({ ...person, username: person.name.toLowerCase(), avatar: null }))];
}
/** The server tag Sam shows on their profile (event.user.serverTag), to try a bot that reads one; nobody else shows one. */
export const PREVIEW_SERVER_TAG = Object.freeze({ text: "TEST", guild: "100000000000000099" });
/** Another camel bot in the test server, whose messages a bot with `hearBots` hears (`as: "pip"`; src/discord/hear-bots.ts). */
export const PREVIEW_BOT = Object.freeze({ id: "200000000000000103", name: "Pip", camelBot: "pip" });

/**
 * Of `count` (table, column) pairs bound as parameters (lowercase), those whose table the database has without the
 * column: a few rows however big the bot is, where its whole schema could pass a query's row cap.
 */
export const missingColumnsSql = (count: number) => `with d(t, c) as (values ${Array.from({ length: count }, () => "(?, ?)").join(", ")}) ` +
  "select d.t, d.c from d join sqlite_schema m on m.type = 'table' and lower(m.name) = d.t " +
  "where not exists (select 1 from pragma_table_xinfo(m.name) p where lower(p.name) = d.c)";
/** How long check and save wait for the live database's answer: it waits behind a live event in progress (up to 2 min). */
const LIVE_SCHEMA_WAIT_MS = 3_000;
/** The most declared columns asked about at once (two parameters each). */
const LIVE_SCHEMA_PAIRS = 1_000;

/** How long a deleted bot's id and name are kept for its owner's camel-builder (deleted_bots, migrations/132). */
const DELETED_KEEP = "48 hours";
/** A bot deleted lately: on its page (`page`) or by camel-builder's delete_bot (`builder`), at `deletedAt`. */
export interface DeletedBot { id: string; name: string; via: "page" | "builder"; deletedAt: string }
const deletedOf = (row: Record<string, unknown>): DeletedBot =>
  ({ id: row.bot as string, name: row.name as string, via: row.via as DeletedBot["via"], deletedAt: (row.deleted_at as Date).toISOString() });

/** An event to preview, as the web app and camel-builder ask for it. */
export interface PreviewInput {
  kind: "message" | "command" | "interaction" | "tool" | "schedule" | "reaction" | "member" | "messageEdited" | "messageDeleted" | "voice" | "boost" | "audit" | "speech" | "authorized" | "presence" | "twitch" | "webhook" | "erlc" | "feed";
  /** reaction: the emoji ("✅", or `<:name:id>`); `messageId` the message reacted to. */
  emoji?: string;
  /** reaction: add (the default) or remove; member: join (the default) or leave; voice: join (the default), leave or move; twitch: online (the default) or offline. */
  action?: "add" | "remove" | "join" | "leave" | "move" | "online" | "offline";
  /** audit: what the entry did (an AuditAction: channelDelete, ban…), by `as` (the person by default). */
  auditAction?: string;
  /**
   * Who says it, when not the owner (someone else in the server, or `pip`, another camel bot: a message only), and in
   * which channel (the test channel's own by default).
   */
  as?: keyof typeof PREVIEW_PEOPLE | "pip";
  /** A message `as` pip: how far down a chain of bots answering bots it is (1 by default; hear-bots.ts). */
  depth?: number;
  channel?: keyof typeof PREVIEW_CHANNELS;
  /** message: the bot's message it replies to (a reply to the bot addresses it). */
  replyTo?: string;
  /**
   * interaction: a form, submitted: a command's (`customId` is the command's name), or one a button opened (`modal`
   * its name, `customId` the button's). Its text inputs and radio groups by field id; its selects and checkbox groups
   * (a member, role or channel select's by name or id); its checkboxes; its file fields take `attachments`.
   */
  fields?: Record<string, string>;
  selected?: Record<string, string[]>;
  checked?: Record<string, boolean>;
  modal?: string;
  /** message: files uploaded to the test channel (uploadPreviewFile), by id, as its attachments; command: its attachment options' files, in order. */
  attachments?: string[];
  /** webhook: the hook name and optional signature headers for an isolated test. */
  webhook?: string;
  headers?: Record<string, string>;
  /** feed: the public HTTPS feed whose latest item to run as a fake event. */
  feed?: string;
  /** schedule: which of its schedules or alarms (or its manifest's schedules) to fire. */
  schedule?: string;
  content?: string;
  /** command: its name, or its group and name as typed after the bot's (`giveaway create`); a command's form: its customId so. */
  command?: string;
  options?: Record<string, string | number | boolean>;
  customId?: string;
  values?: string[];
  /** interaction: the message the component is on; messageEdited and messageDeleted: the message edited or deleted. */
  messageId?: string;
  tool?: string;
  args?: Record<string, unknown>;
  /** tool: the call, when one of the preview's agents made it (else as the manifest's first agent would). */
  call?: ToolEvent["call"];
  /**
   * command, interaction: run through someone's own install of its app ("Add to my apps") where the app isn't, as
   * live: `context: "user"` (a `userInstall` command, or a click on its answer), where the bot can only answer.
   */
  userInstall?: boolean;
}

/** What a new bot starts as: a reply to mentions and one command, for the builder to make into the described bot. */
export const TEMPLATE = `// This bot's code: an ES module with its manifest (slash commands and schedules) and its handlers.
// \`import type\` from "camel-bots" gives the types of events and ctx; check typechecks against them.
import type { Bot, Manifest } from "camel-bots";

export const manifest = {
  storage: "server",
  commands: [{ name: "hello", description: "Say hello" }],
} satisfies Manifest;

export default {
  async message(event, ctx) {
    if (event.message.mentionsBot) await ctx.reply(\`Hi \${event.user.name}!\`);
  },
  async command(event, ctx) {
    if (event.name === "hello") await ctx.reply(\`Hello, \${event.user.name}!\`);
  },
} satisfies Bot;
`;

const FILE_PATH = /^[A-Za-z0-9_-][A-Za-z0-9_.\/-]{0,199}$/;
const FILE_TYPES = /\.(m?[tj]s|json|md)$/;
/** A page: `ui/<id>.tsx` (docs/design/pages.md), the one place a .tsx file is a bot's. */
const PAGE_FILE = /^ui\/[a-z][a-z0-9-]{0,31}\.tsx$/;

/** A draft file's path: relative, normalized, and one of the kinds a bot is made of. */
export function filePath(path: string): string {
  const normal = posix.normalize(path);
  if (!FILE_PATH.test(path) || normal !== path || normal.startsWith("..") || normal.includes("/../") || normal.includes("//")) throw badRequest(`Invalid file path: ${path}`);
  // ui/ holds pages and nothing else: a page's file is ui/<id>.tsx, and the backend bundle and typecheck never see
  // anything under ui/ (codeOf leaves it out), so another file there would be saved and silently not run.
  if (path.startsWith("ui/")) {
    if (PAGE_FILE.test(path)) return path;
    throw badRequest("ui/ holds pages only: a page is ui/<id>.tsx, with an id of lowercase letters, digits and - (up to 32, starting with a letter), like ui/index.tsx; move this file out of ui/ (a page can't import it)");
  }
  if (path.endsWith(".tsx")) throw badRequest("A .tsx file is a page, and pages live in ui/: ui/<id>.tsx");
  if (!FILE_TYPES.test(path)) throw badRequest("A bot's files are .ts, .js, .mjs, .mts, .json or .md; a page is ui/<id>.tsx");
  return path;
}

export interface BotsDeps {
  tierGates?: TierGates;
  copies?: ServerCopies;
  webhooks?: Webhooks;
  voiceLibrary?: Pick<import("../app/camelrun.ts").CamelRun, "searchVoices">;
  journey?: import("../journey/journey.ts").BotJourney;
  db: Db;
  admin: DiscordAdmin & { directory: PgBotDirectory };
  versions: Versions;
  dispatcher: Dispatcher;
  /** The node's release: point the bot at a version, sync schedules, then its manifest and commands. */
  release(bot: string, version: number, healBase?: number, actor?: string): Promise<void>;
  /** Best-effort qualification after publishing, including template starts without a builder message. */
  qualifyReferral?: (owner: string) => Promise<void>;
  /** The app's REST client (its bot token): channels of guilds. */
  rest: DiscordRest;
  pool?: CodeExecutor;
  /** Optional structural bundler/typechecker (e.g. pure-Workers `WorkerBuilds`, avoiding native `esbuild`/`child_process`). */
  builds?: BuildsLike;
  /** Called after a bot is created, and before it is deleted (its draft leaves camel-builder, and its volume goes). */
  onCreate?(bot: string, owner: string): Promise<void>;
  onDelete?(bot: string): Promise<void>;
  /** After a reset of a bot's test data: its old generation's preview agents go (BotAgents.removePreview). */
  onPreviewReset?(bot: string, generation: number): Promise<void>;
  /** The test channels' runs, shared with the node's agent turns (one per process, so its readers wake at once). */
  runs?: PreviewRuns;
  /** Their files: attachments sent to the bot, and the files it attached. */
  previewFiles?: PreviewFiles;
  /** Delete the bot's saved card pictures from object storage with the bot. */
  imageAssets?: Pick<BotImageAssets, "removeAll">;
  /** Bots' source: their camelRun projects (src/api/drafts.ts), which the saved code and each version are snapshots of. */
  drafts: Drafts;
  /** Per-server profiles on the shared app (the node's worker applies them); made here when not given. */
  profiles?: ServerProfiles;
  /** The shared camel app's id: a grant link's for a bot on it (reach's voice). */
  sharedAppId?: string;
  /** Voice (VOICE=on): Settings -> Voice previews and recording cleanup. */
  voice?: Pick<VoiceCalls, "previewVoice" | "forgetRecordings">;
  /** First real users (src/api/first-users.ts): a bot's first go-live, kept as it's added to its first channel. */
  firstUsers?: Pick<import("./first-users.ts").FirstUsers, "wentLive">;
  /**
   * No "Made with camelAI" line for people who pay (src/app/made-with-off.ts): there only while paid credits are on.
   * A bot then has `madeWith` (withMadeWith) and its switch (setMadeWith).
   */
  madeWith?: MadeWithOff;
  /** Bots' secrets (ctx.secrets); without them (no vault on this server), a bot can't have any. */
  secrets?: BotSecrets;
}

const iso = (value: Date | string) => new Date(value).toISOString();

/**
 * A hash of a draft's sources (what a release keeps: backend and page files, without notes), each as its path and content with their
 * byte lengths before them, in path order.
 */
export function sourceHash(sources: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(sources).filter(path => !path.endsWith(".md")).sort()) {
    hash.update(`${Buffer.byteLength(path)}:${path}${Buffer.byteLength(sources[path])}:${sources[path]}`);
  }
  return hash.digest("hex");
}

/** A `model` in a ctx.ai call's options (`ai({ prompt, model: … })`, or shorthand), as the code says it. */
const AI_MODEL_OPTION = /\bai\s*\(\s*\{[^{}]*\bmodel\b\s*[:,}]/;
const MODEL_IGNORED = "is ignored: camel chooses the model every bot's AI runs on";

/**
 * What check, save and a release warn of (never fail on): a `model` the bot names, for ctx.ai in its code (`code`: its
 * sources, or a version's script) or a manifest agent. It is accepted, so bots that still have one release, and ignored.
 */
export function modelWarnings(manifest: BotManifest | undefined, code: Record<string, string>): string[] {
  return [
    ...Object.entries(code).filter(([, content]) => AI_MODEL_OPTION.test(content)).map(([path]) => `ctx.ai's model option (in ${path}) ${MODEL_IGNORED}`),
    ...Object.entries(manifest?.agents ?? {}).filter(([, config]) => config.model !== undefined).map(([name]) => `Agent "${name}"'s model ${MODEL_IGNORED}`),
  ];
}

/**
 * What check and save warn of for a camel-app bot that shares a channel with another camel-app bot answering messages
 * (`others`, their names): its `message` handler reads neither `forOtherBot` nor `mentionsBot`, so it would answer what
 * is said to the other bot too. Code that names either is taken to choose (a moderation or logging bot reads everything
 * on purpose, and is told so).
 */
export function crowdWarnings(handlers: string[] | undefined, code: Record<string, string>, others: string[]): string[] {
  if (!others.length || !handlers?.includes("message")) return [];
  if (Object.entries(code).some(([path, content]) => !path.endsWith(".md") && /\b(forOtherBot|mentionsBot)\b/.test(content))) return [];
  return [`It shares a channel with ${others.join(", ")} (camel bots, one @camelBot): its message handler answers messages for them too. Start it with \`if (event.message.forOtherBot) return;\`, unless it should see every message (moderation, logging)`];
}

/**
 * What check and save warn of for a bot on the camel app (not its own) whose commands say `userInstall` or `dms`: the
 * camel app's commands are server commands, and its "Add to my apps" is /camel's (one app can't hold every bot's
 * commands in people's accounts), so neither does anything there.
 */
export function sharedAppWarnings(manifest: BotManifest | undefined, ownApp: boolean): string[] {
  if (ownApp) return [];
  const named = (key: "userInstall" | "dms") => (manifest?.commands ?? []).filter(command => command[key] === true)
    .map(command => `/${command.group ? `${command.group} ` : ""}${command.name}`).join(", ");
  const user = named("userInstall");
  const dms = named("dms");
  return [
    ...(user ? [`${user}: userInstall ("Add to my apps") does nothing on the camel app, where commands work only in servers the bot is added to. ` +
      "It needs the bot on its own Discord app (request_bot_token, then switch_app): offer that, and never say \"Add to my apps\" works before"] : []),
    ...(dms ? [`${dms}: dms does nothing on the camel app (its commands work only in servers); people chat with it in DMs through dmChat. A command in DMs needs its own app (request_bot_token)`] : []),
  ];
}

/** Why a bot on the camel app has no "Add to my apps" (a preview's `userInstall`, sharedAppWarnings). */
const USER_INSTALL_SHARED = "userInstall: \"Add to my apps\" is only for a bot on its own Discord app (request_bot_token, then switch_app); " +
  "on the camel app its commands work only in servers it's added to";

/** The template's sources' hash: a bot never saved has the template as its saved code. */
export const TEMPLATE_HASH = sourceHash({ [ENTRY]: TEMPLATE });
/** Recognize already-created starters after the default storage change. */
export const LEGACY_TEMPLATE_HASH = sourceHash({ [ENTRY]: TEMPLATE.replace('  storage: "server",\n', "") });


/** New manifest values, including entries added to lists and nested settings. Manifests are stored as JSON. */
function manifestChanges(before: BotManifest, manifest: BotManifest) {
  const after = JSON.parse(JSON.stringify(manifest)) as BotManifest;
  function added(before: unknown, after: unknown): unknown {
    if (isDeepStrictEqual(before, after)) return undefined;
    if (Array.isArray(after)) {
      const entries = after.filter(entry => !Array.isArray(before) || !before.some(old => isDeepStrictEqual(old, entry)));
      return entries.length ? entries : undefined;
    }
    if (after && typeof after === "object") {
      if (before === undefined) return after;
      const entries = Object.entries(after).flatMap(([key, value]) => {
        const change = added(before && typeof before === "object" ? (before as Record<string, unknown>)[key] : undefined, value);
        return change === undefined ? [] : [[key, change]];
      });
      return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return after;
  }
  return { changed: !isDeepStrictEqual(before, after), added: (added(before, after) ?? {}) as Record<string, unknown> };
}

/** What a member, role, mentionable or channel option or select picks from in the test server. */
type PickKind = "user" | "role" | "mentionable" | "channel";
const PICK_KINDS: Record<string, PickKind> = { user: "user", role: "role", mentionable: "mentionable", channel: "channel", userSelect: "user", roleSelect: "role", mentionableSelect: "mentionable", channelSelect: "channel" };

/**
 * Why a submitted form's customId names no command's form (#213: camel-builder gave a button's customId without its
 * modal): the commands that have one, and the manifest's modals a button opens.
 */
/** Whether a preview gives a form any values. */
const formValues = (input: Pick<PreviewInput, "fields" | "selected" | "checked">) =>
  [input.fields, input.selected, input.checked].some(given => !!given && Object.keys(given).length > 0);

/** A preview as camel-builder may send it: its kind left out when a field names the event (previewKind). */
export type PreviewAsked = Omit<PreviewInput, "kind"> & { kind?: PreviewInput["kind"] | undefined };

/** The fields that name an event when a preview leaves out its kind, and the fields of other events each may have beside it. */
const PREVIEW_NAMES = {
  command: { kind: "command", with: ["options", "fields", "selected", "checked", "modal"] },
  customId: { kind: "interaction", with: ["values", "messageId", "fields", "selected", "checked", "modal"] },
  schedule: { kind: "schedule", with: [] },
  emoji: { kind: "reaction", with: ["messageId", "action"] },
  content: { kind: "message", with: [] },
} as const satisfies Record<string, { kind: PreviewInput["kind"]; with: readonly string[] }>;
const PREVIEW_EVENT_FIELDS = ["options", "values", "messageId", "fields", "selected", "checked", "modal", "action", "auditAction", "webhook", "headers", "feed", "tool", "args"] as const;

/**
 * The kind a preview's fields name, when it left it out (#276: 45 of 123 failed previews). Refused when none names one,
 * or they disagree: two names, or a field of another event (with content, options may mean a command left unnamed).
 */
function previewKind(input: PreviewAsked): PreviewInput["kind"] {
  const given = (value: unknown) => typeof value === "string" ? !!value.trim() : !!value && (typeof value !== "object" || Object.keys(value).length > 0);
  const names = (Object.keys(PREVIEW_NAMES) as Array<keyof typeof PREVIEW_NAMES>).filter(name => given(input[name]));
  const [name, other] = names;
  if (!name) throw badRequest("kind: which event to run. No field names one: send kind, or one of command, customId, schedule, emoji or content");
  if (other) throw badRequest(`kind: ${names.join(" and ")} name different events: send kind to say which`);
  const { kind, with: allowed } = PREVIEW_NAMES[name];
  const stray = PREVIEW_EVENT_FIELDS.filter(field => given(input[field]) && !(allowed as readonly string[]).includes(field));
  if (stray.length) throw badRequest(`kind: ${name} means kind ${kind}, but ${stray.join(" and ")} belong${stray.length === 1 ? "s" : ""} to another event: send kind to say which`);
  return kind;
}

/**
 * A preview as meant when its kind and its fields disagree (camel-builder's usual slips): an interaction named by
 * `command` alone is that command run (or its form, with values); `customId` alone, an interaction; text alone, a message.
 * Empty strings are left out, as not given. A kind left out is the one its fields name (previewKind); one given stays
 * the starting point, whatever else they say.
 */
export function previewAsked(input: PreviewAsked): PreviewInput {
  const asked = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== "")) as unknown as PreviewInput;
  asked.kind ??= previewKind(input);
  // Recover only when one field unambiguously names the event. Never invent text, a component or form values.
  const chat = asked.kind === "message" || asked.kind === "command" || asked.kind === "interaction";
  const message = !!asked.content?.trim() || !!asked.attachments?.length;
  if (chat && !asked.customId && asked.command && (asked.kind !== "message" || !message)) {
    const { command, ...rest } = asked;
    return formValues(asked) ? { ...rest, kind: "interaction", customId: command } : { ...rest, kind: "command", command };
  }
  if (chat && asked.customId && !asked.command && (asked.kind !== "message" || !message)) return { ...asked, kind: "interaction" };
  if (chat && message && !asked.command && !asked.customId && !asked.fields && !asked.selected && !asked.checked && !asked.modal && !asked.options && !asked.values) {
    return { ...asked, kind: "message" };
  }
  return asked;
}

/**
 * What a builder's preview may take by default, read only when it left one out: the bot's commands and the ones with a
 * form, its schedules and alarms (set in the test data, and its manifest's), and the buttons and selects the latest
 * preview showed (a component's latest message). `undefined` when the code doesn't build: nothing is defaulted then.
 */
export type PreviewOffered = { commands: string[]; forms: string[]; schedules: string[]; components: Array<{ customId: string; messageId: string }> } | undefined;

/** The text a builder's message or speech preview with none sends. */
export const PREVIEW_DEFAULT_TEXT = "hi";

/**
 * A builder's preview with what it left out filled in where exactly one value makes sense (camel-builder's usual slips,
 * ~800 failed calls 2026-10-24..28): a message or speech with no text says "hi"; a command, schedule or component left
 * unnamed is the bot's only one. Each one taken is said in `defaulted`. Never a guess between several: then the error
 * names them, so the next call can be right.
 */
export async function previewDefaults(given: PreviewAsked, offer: () => Promise<PreviewOffered>): Promise<{ input: PreviewInput; defaulted: string[] }> {
  const input = previewAsked(given);
  const quoted = (list: string[]) => list.map(entry => JSON.stringify(entry)).join(", ");
  if ((input.kind === "message" && !input.content?.trim() && !input.attachments?.length) || (input.kind === "speech" && !input.content?.trim())) {
    return { input: { ...input, content: PREVIEW_DEFAULT_TEXT }, defaulted: [`no content given: ${input.kind === "speech" ? "said" : "sent"} "${PREVIEW_DEFAULT_TEXT}"`] };
  }
  if (input.kind === "command" && !input.command) {
    const offered = await offer();
    if (!offered) return { input, defaulted: [] };
    const { commands } = offered;
    if (commands.length === 1) return { input: { ...input, command: commands[0] }, defaulted: [`no command given: ran /${commands[0]}, the bot's only command`] };
    throw badRequest(commands.length
      ? `command: which of the bot's commands to run (its name, no /): ${quoted(commands)}. A button or select is kind interaction, with its customId`
      : "command: the bot's manifest has no commands. A button or select is kind interaction, with its customId; a message is kind message");
  }
  if (input.kind === "schedule" && !input.schedule) {
    const offered = await offer();
    if (!offered) return { input, defaulted: [] };
    const { schedules } = offered;
    if (schedules.length === 1) return { input: { ...input, schedule: schedules[0] }, defaulted: [`no schedule given: fired "${schedules[0]}", the bot's only schedule or alarm`] };
    throw badRequest(schedules.length
      ? `schedule: which schedule or alarm to fire: ${quoted(schedules)}`
      : "schedule: the bot has no schedule or alarm to fire: none in its manifest, and none set in the preview (an alarm the code sets exists once a preview ran the code that sets it)");
  }
  if (input.kind === "interaction" && !input.customId) {
    const offered = await offer();
    if (!offered) return { input, defaulted: [] };
    // Form values without a modal: a command's form, submitted (customId its name).
    if (formValues(input) && !input.modal) {
      const { forms } = offered;
      if (forms.length === 1) return { input: { ...input, customId: forms[0] }, defaulted: [`no customId given: submitted /${forms[0]}'s form, the bot's only command with one`] };
      throw badRequest(forms.length
        ? `customId: which command's form to submit (customId its name): ${quoted(forms)}`
        : "customId: no command of the bot's has a form. A form a button opened: modal its name, customId and messageId the button's");
    }
    const ids = [...new Map(offered.components.map(entry => [entry.customId, entry])).values()];
    if (ids.length === 1) {
      const [only] = ids;
      const messageId = input.messageId ?? only!.messageId;
      return { input: { ...input, customId: only!.customId, messageId }, defaulted: [`no customId given: used "${only!.customId}" (message ${messageId}), the only button or select the latest preview showed`] };
    }
    throw badRequest(ids.length
      ? `customId: which button or select (copy its customId and messageId): the latest preview showed ${ids.map(entry => `${JSON.stringify(entry.customId)} (messageId ${entry.messageId})`).join(", ")}`
      : "customId: no preview has shown a button or select yet: preview what posts one, then copy its customId and messageId from the actions. A command's form: customId the command's name, with its fields. A slash command itself is kind command");
  }
  return { input, defaulted: [] };
}

/** The buttons and selects (with a customId) of the latest message a component was on, in a preview's actions. */
export function previewComponents(actions: readonly PreviewAction[]): Array<{ customId: string; messageId: string }> {
  type Written = { customId?: string; components?: unknown[]; accessory?: unknown };
  const walk = (components: unknown[]): string[] => (components as Written[]).flatMap(component => [
    ...(typeof component?.customId === "string" && component.customId ? [component.customId] : []),
    ...walk([...(component?.components ?? []), ...(component?.accessory ? [component.accessory] : [])]),
  ]);
  for (const action of [...actions].reverse()) {
    if (!("message" in action)) continue;
    const messageId = "id" in action ? action.id : action.messageId;
    const ids = walk([...(action.message.components ?? []), ...(action.message.layout ?? [])]);
    if (ids.length) return [...new Set(ids)].map(customId => ({ customId, messageId }));
  }
  return [];
}

/**
 * The command a preview names: by its group and name as typed after the bot's (`giveaway create`), or by its name
 * alone when no other command has it (the ungrouped one when one is). Throws when the name is several groups'.
 */
export function previewCommand(manifest: Pick<BotManifest, "commands">, named: string): NonNullable<BotManifest["commands"]>[number] | undefined {
  const [first = "", second] = named.trim().split(/\s+/);
  if (second !== undefined) return findCommand(manifest.commands, second, first);
  const found = findCommand(manifest.commands, first, undefined, true);
  const groups = (manifest.commands ?? []).filter(entry => entry.name === first && entry.group !== undefined).map(entry => commandPath(entry));
  if (!found && groups.length > 1) throw badRequest(`/${first} is in more than one group (${groups.map(path => `/${path}`).join(", ")}): name it with its group, as "${groups[0]}"`);
  return found;
}

function noForm(manifest: Pick<BotManifest, "commands" | "modals">, customId: string): string {
  const command = previewCommand(manifest, customId);
  const forms = (manifest.commands ?? []).filter(entry => entry.modal).map(entry => commandPath(entry));
  const modals = Object.keys(manifest.modals ?? {});
  return [
    command ? `/${customId} has no form: run it with kind command.` : `No command is named "${customId}", so it has no form.`,
    forms.length ? `Commands with a form (customId their name): ${forms.join(", ")}.` : "",
    modals.length ? `A form a button or select opened: modal its name (${modals.join(", ")}), customId and messageId the button's or select's.` : "",
  ].filter(Boolean).join(" ");
}

type StandIn = { id: string; name: string; type: "role" | "user" | ChannelKind };

/** Only this event sees the extra targets. Keep the shared copy and the bot's own made objects untouched. */
function withStandIns(copy: ServerCopy | null, targets: Iterable<StandIn>) {
  const channels = [...(copy?.channels ?? [])], roles = [...(copy?.roles ?? [])];
  const people: { id: string; name: string }[] = [];
  for (const { id, name, type } of targets) {
    if (type === "user") people.push({ id, name });
    else if (type === "role") {
      roles.push({ id, name, color: 0, position: copy ? Math.max(0, (copy.botRole?.position ?? 0) - 1) : PREVIEW_ROLES.length + 1,
        permissions: [], managed: false, hoist: false, mentionable: false });
    } else {
      channels.push({ id, name, type, guild: copy?.guild ?? PREVIEW_GUILD, topic: null, category: null, slowmode: 0,
        nsfw: false, position: channels.length, overwrites: [] });
    }
  }
  return { people, channels, roles: roles.sort((a, b) => b.position - a.position) };
}

/**
 * Who or what a preview's value names in the test server: an id, a mention (`<@id>`, `<@&id>`, `<#id>`) or a name (you,
 * alex, sam; its roles; try, general). Its id, recorded in `resolved`; an id it doesn't know is passed on unresolved.
 */
function previewPick(kind: PickKind, raw: unknown, at: string, owner: { id: string; name: string }, picks: ReturnType<typeof picked>, channelTypes?: readonly ChannelKind[]): Snowflake {
  const { made, resolved, standIns, channelRestrictions } = picks;
  const people = [{ ...owner, keys: ["me", "you", owner.name.toLowerCase()] }, ...Object.entries(PREVIEW_PEOPLE).map(([key, person]) => ({ ...person, keys: [key] }))];
  const text = String(raw).trim();
  const id = /^<(?:@[!&]?|#)(\d{15,21})>$/.exec(text)?.[1] ?? text.replace(/^[@#]/, "");
  const key = id.toLowerCase();
  const person = kind === "user" || kind === "mentionable" ? people.find(p => p.id === id || p.keys.includes(key)) : undefined;
  const { roles, channels: allChannels } = previewTargets(made);
  const role = kind === "role" || kind === "mentionable" ? roles.find(r => r.id === id || r.name.toLowerCase() === key) : undefined;
  const channels = allChannels.filter(c => !channelTypes?.length || channelTypes.some(type => type === c.kind));
  const channel = kind === "channel" ? channels.find(c => c.id === id || c.name.toLowerCase() === key) : undefined;
  if (person) resolved.users[person.id] = { id: person.id, name: person.name, avatar: discordAvatar(person) };
  else if (role) resolved.roles[role.id] = { id: role.id, name: role.name };
  else if (channel) resolved.channels[channel.id] = { id: channel.id, name: channel.name };
  else {
    const guild = made.copy?.guild ?? PREVIEW_GUILD;
    // A known channel that didn't match above is the wrong type, even when given by ID.
    const incompatible = kind === "channel" && allChannels.some(c => c.id === id || c.name.toLowerCase() === key);
    const restricted = kind === "channel" && channelTypes?.length && !channelTypes.includes("text");
    const occupied = (value: string) => value === guild || value === made.copy?.botRole?.id
      || [...roles, ...allChannels, ...people].some(target => target.id === value);
    if (/^\d{15,21}$/.test(id)) {
      if (kind === "role" && id === guild) throw badRequest(`${at}: @everyone isn't a selectable role`);
      if (!incompatible) {
        const previous = standIns.get(id);
        if (previous && (previous.type === "role" || previous.type === "user")) {
          if (kind === previous.type || kind === "mentionable") return id;
          throw badRequest(`${at}: ${id} already identifies a ${previous.type} in this preview`);
        }
        if (previous && kind !== "channel") throw badRequest(`${at}: ${id} already identifies a channel in this preview`);
        if (kind !== "channel" || !channelTypes?.length) return id;

        // Several pickers can refer to one unknown ID. Intersect restrictions even when
        // the first picker allowed the usual text fallback. Keep the ID unresolved.
        const earlier = channelRestrictions.get(id);
        const allowed = earlier ? earlier.filter(type => channelTypes.includes(type)) : channelTypes;
        if (!allowed.length) throw badRequest(`${at}: incompatible channel types for ${id}`);
        channelRestrictions.set(id, allowed);
        if (previous && !earlier) {
          if (allowed.some(type => type === previous.type)) return id;
          throw badRequest(`${at}: ${id} already identifies a ${previous.type} in this preview`);
        }
        if (allowed.includes("text")) return id;
        if (!occupied(id)) {
          const type = allowed[0]!;
          standIns.set(id, { id, name: type, type });
          return id;
        }
      }
    } else if (typeof raw === "string" && id && id === id.trim() && !/^\d+$|[<>\r\n]|^[@#]/.test(id)
        && key !== "everyone" && key !== "here") {
      // An unknown mentionable could be either a role or a person. Keep ordinary made-up
      // text channels strict and never invent members of a copied server.
      const type = kind === "role" ? "role" : kind === "user" && !made.copy ? "user"
        : kind === "channel" && !incompatible && (made.copy || restricted) ? channelTypes?.[0] ?? "text" : undefined;
      if (type) {
        const hash = createHash("sha256").update(JSON.stringify([guild, type, key])).digest();
        const synthetic = String(8_000_000_000_000_000_000n + hash.readBigUInt64BE() % 1_000_000_000_000_000_000n);
        const target = standIns.get(synthetic) ?? { id: synthetic, name: id, type };
        if (!occupied(synthetic) && target.type === type && target.name.toLowerCase() === key) {
          standIns.set(synthetic, target);
          const named = { id: synthetic, name: target.name };
          if (type === "user") resolved.users[synthetic] = { ...named, avatar: discordAvatar(named) };
          else resolved[type === "role" ? "roles" : "channels"][synthetic] = named;
          return synthetic;
        }
      }
    }
    const names = (list: string[]) => made.copy && list.length > 25 ? `${list.slice(0, 25).join(", ")} and ${list.length - 25} more`
      : list.length > 1 ? `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]}` : list.join("");
    const roleNames = names(roles.map(r => r.name));
    // An option for a kind of channel the test server has none of (category, forum…): say what it has, not "()".
    const lookup = made.copy && kind !== "user" ? ". Call read_test_server and retry with a listed id." : "";
    if (made.copy && kind === "channel" && !channels.length) {
      throw badRequest(`${at}: ${made.copy.server.name} has no ${channelTypes!.join(" or ")} channel (only ${names(allChannels.map(channel => channel.name))}): give a Discord id (any 17–20 digits), or use a new name to simulate a ${channelTypes![0]} channel${lookup}`);
    }
    if (kind === "channel" && !channels.length) {
      throw badRequest(`${at}: the test server has no ${channelTypes!.join(" or ")} channel (only text channels try and general, and voice channels lounge and games): give a Discord id (any 17–20 digits), which the preview passes on as it is, or use a new name to simulate a ${channelTypes![0]} channel`);
    }
    const known = { user: "you, alex or sam", role: roleNames, mentionable: made.copy ? names(["you", "alex", "sam", ...roles.map(role => role.name)]) : `you, alex, sam, ${roleNames}`, channel: names(channels.map(c => c.name)) }[kind];
    throw badRequest(`${at}: ${JSON.stringify(text)} isn't one of ${made.copy && kind !== "user" ? `${made.copy.server.name}'s` : "the test server's"} (${known}): give one of those, or a Discord id${lookup}`);
  }
  return person?.id ?? role?.id ?? channel?.id ?? id;
}

/**
 * The test server's roles and channels, as a preview picks them: the copied server's (its @everyone left out) or the
 * made-up one's, with those the bot made; the channels are its text ones, the try channel and its voice channels.
 */
function previewTargets(made: Made): { roles: Array<{ id: Snowflake; name: string; color?: number; managed?: boolean }>; channels: Array<{ id: Snowflake; name: string; kind: string }> } {
  const roles = [...(made.copy ? made.copy.roles.filter(role => role.id !== made.copy!.guild) : PREVIEW_ROLES), ...made.roles];
  const channels = made.copy ? [
    ...made.copy.channels.map(channel => ({ id: channel.id, name: channel.name, kind: channel.type as string })),
    { id: PREVIEW_CHANNELS.try, name: "try", kind: "text" },
    ...Object.entries(PREVIEW_VOICE).map(([name, cid]) => ({ id: cid, name, kind: "voice" })),
    ...made.channels.map(channel => ({ ...channel, kind: channel.type ?? "text" })),
  ] : [
    ...Object.entries(PREVIEW_CHANNELS).map(([name, cid]) => ({ id: cid, name, kind: "text" })), ...made.channels.map(c => ({ ...c, kind: c.type ?? "text" })),
    ...Object.entries(PREVIEW_VOICE).map(([name, cid]) => ({ id: cid, name, kind: "voice" })),
  ];
  return { roles, channels };
}

/**
 * The copied server's channels its @everyone can't see, as `everyoneSees` reads a live server's: unless @everyone is an
 * Administrator, one whose own @everyone overwrite denies View Channel, or whose category's does without the channel
 * allowing it back, or any not allowed it when @everyone lacks View Channel. The made-up server's are everyone's.
 */
function previewPrivate(copy: ServerCopy | undefined): Set<Snowflake> {
  const hidden = new Set<Snowflake>();
  if (!copy) return hidden;
  const base = copy.roles.find(role => role.id === copy.guild)?.permissions;
  if (base?.includes("administrator")) return hidden;
  const everyone = (channel: ChannelInfo | undefined) => channel?.overwrites.find(entry => "role" in entry && entry.role === copy.guild);
  for (const channel of copy.channels) {
    const own = everyone(channel);
    if (own?.allow.includes("view")) continue;
    const category = channel.category ? copy.channels.find(entry => entry.id === channel.category) : undefined;
    if (own?.deny.includes("view") || everyone(category)?.deny.includes("view") || (base && !base.includes("view"))) hidden.add(channel.id);
  }
  return hidden;
}

function picked(made: Made) {
  return {
    made, resolved: { users: {}, roles: {}, channels: {} } as Required<Resolved>,
    standIns: made.standIns ?? new Map<string, StandIn>(),
    channelRestrictions: new Map<string, readonly ChannelKind[]>(),
  };
}

/** The roles and channels the bot made in earlier previews of its test data (#225): picked by name too. */
type Made = { standIns?: Map<string, StandIn>; roles: ReadonlyArray<{ id: Snowflake; name: string }>; channels: ReadonlyArray<{ id: Snowflake; name: string; type?: ChannelInfo["type"] }>; copy?: ServerCopy };
const NOTHING_MADE: Made = { roles: [], channels: [] };
/** `resolved` without its empty maps, or nothing. */
function found(resolved: Required<Resolved>): { resolved?: Resolved } {
  const named = Object.fromEntries(Object.entries(resolved).filter(([, entries]) => Object.keys(entries).length)) as Resolved;
  return Object.keys(named).length ? { resolved: named } : {};
}

/** A preview command's user, role, mentionable and channel options, as Discord gives them: ids, and `resolved`. */
export function previewMentions(
  spec: NonNullable<BotManifest["commands"]>[number] | undefined, values: Record<string, unknown>, owner: { id: string; name: string }, made: Made = NOTHING_MADE,
): { options: Record<string, unknown>; resolved?: Resolved } {
  const options = { ...values };
  const picks = picked(made);
  for (const option of spec?.options ?? []) {
    const kind = PICK_KINDS[option.type];
    if (values[option.name] !== undefined && kind) options[option.name] = previewPick(kind, values[option.name], option.name, owner, picks, option.channelTypes);
  }
  return { options, ...found(picks.resolved) };
}

/** A member, role, mentionable or channel select's values, chosen in a preview: ids, and `resolved`. */
export function previewPicks(type: string, values: string[], owner: { id: string; name: string }, made: Made = NOTHING_MADE, channelTypes?: ChannelKind[]): { values: string[]; resolved?: Resolved } {
  const kind = PICK_KINDS[type];
  if (!kind) return { values };
  const picks = picked(made);
  return { values: values.map((value, i) => previewPick(kind, value, `values[${i}]`, owner, picks, channelTypes)), ...found(picks.resolved) };
}

/**
 * A form's values given in the wrong place where what was meant is plain (#276, camel-builder's usual slip): a select's
 * value in fields is that one choice, a single choice in selected for a text input or radio is its text, and "true" or
 * "false" in fields for a checkbox is checked. Anything else stays where it was given, for previewForm to refuse.
 */
function moved<Field extends { id: string }>(
  given: Pick<PreviewInput, "fields" | "selected" | "checked">, byId: Map<string, Field>, bucket: (field: Field) => string,
): Pick<PreviewInput, "fields" | "selected" | "checked"> {
  const fields = { ...given.fields }, selected = { ...given.selected }, checked = { ...given.checked };
  for (const [id, value] of Object.entries(given.fields ?? {})) {
    const field = byId.get(id);
    const to = field && bucket(field);
    if (to === "selected") { delete fields[id]; selected[id] ??= [value]; }
    if (to === "checked" && /^(true|false)$/.test(value)) { delete fields[id]; checked[id] ??= value === "true"; }
  }
  for (const [id, values] of Object.entries(given.selected ?? {})) {
    const field = byId.get(id);
    if (field && bucket(field) === "fields" && values.length === 1) { delete selected[id]; fields[id] ??= values[0]!; }
  }
  return { fields, selected, checked };
}

/**
 * A form submitted in a preview, checked as Discord's modal would have it (required fields, lengths, choices, how
 * many): its values as the live edge reads them. A form's files are the uploads given, filling its file fields in
 * order (one each; a form with one file field takes them all).
 */
export function previewForm(
  modal: BotModal, given: Pick<PreviewInput, "fields" | "selected" | "checked">, uploads: Attachment[], owner: { id: string; name: string }, made: Made = NOTHING_MADE,
): ModalValues {
  const out = { fields: {} as Record<string, string>, selected: {} as Record<string, string[]>, checked: {} as Record<string, boolean>, files: {} as Record<string, Attachment[]> };
  const picks = picked(made);
  const inputs = modal.fields.filter((field): field is Exclude<ModalField, { type: "text" }> => field.type !== "text");
  // Where each field's value goes: text and radio in fields, a checkbox in checked, a file in attachments, the rest in selected.
  const bucket = (field: (typeof inputs)[number]) => field.type === undefined || field.type === "input" || field.type === "radio" ? "fields"
    : field.type === "checkbox" ? "checked" : field.type === "file" ? "attachments" : "selected";
  const byId = new Map(inputs.map(field => [field.id, field]));
  const where = (field: (typeof inputs)[number]) => `${field.label} (${bucket(field)}${bucket(field) === "attachments" ? "" : `.${field.id}`})`;
  given = moved(given, byId, bucket);
  for (const [place, ids] of [["fields", Object.keys(given.fields ?? {})], ["selected", Object.keys(given.selected ?? {})], ["checked", Object.keys(given.checked ?? {})]] as const) {
    for (const id of ids) {
      const field = byId.get(id);
      if (!field) throw badRequest(`The form has no field ${id} (its fields: ${inputs.map(where).join(", ")})`);
      if (bucket(field) !== place) throw badRequest(`${id} was given in ${place}, but ${field.label} is a ${field.type ?? "text input"}: give it as ${where(field)}`);
    }
  }
  const fileFields = inputs.filter(field => field.type === "file");
  if (uploads.length && !fileFields.length) throw badRequest("The form has no file field for the files");
  const missing: Array<(typeof inputs)[number]> = [];
  const count = (label: string, n: number, min: number, max: number) => {
    if (n < min || n > max) throw badRequest(`${label} takes ${min === max ? min : `${min} to ${max}`}, not ${n}`);
  };
  for (const field of inputs) {
    const required = !("required" in field) || field.required !== false;
    switch (field.type ?? "input") {
      case "input": {
        const f = field as Extract<ModalField, { style?: unknown }>;
        const text = given.fields?.[f.id] ?? "";
        if (!text.trim()) { if (required) missing.push(field); break; }
        if (text.length < (f.min ?? 0) || text.length > (f.max ?? 4000)) throw badRequest(`${f.label} takes ${f.min ?? 0} to ${f.max ?? 4000} characters`);
        out.fields[f.id] = text;
        break;
      }
      case "radio": {
        const f = field as Extract<ModalField, { type: "radio" }>;
        const choice = given.fields?.[f.id];
        if (choice === undefined || choice === "") { if (required) missing.push(field); break; }
        if (!f.options.some(option => option.value === choice)) throw badRequest(`${f.label}: choose one of ${f.options.map(option => option.value).join(", ")}`);
        out.fields[f.id] = choice;
        break;
      }
      case "checkbox":
        out.checked[field.id] = given.checked?.[field.id] === true;
        break;
      case "file": {
        const f = field as Extract<ModalField, { type: "file" }>;
        const index = fileFields.indexOf(f);
        const mine = fileFields.length === 1 ? uploads : uploads.slice(index, index + 1);
        if (!mine.length) { if (required) missing.push(field); break; }
        count(f.label, mine.length, f.min ?? 1, f.max ?? 1);
        const misfit = mine.find(file => !fileTypeFits(f.fileTypes, file));
        if (misfit) throw badRequest(`${f.label} takes ${f.fileTypes!.join(", ")} files, not ${misfit.name}`);
        out.files[f.id] = mine;
        break;
      }
      default: {
        // A select, a member, role, mentionable or channel select, or a checkbox group.
        const f = field as { id: string; label: string; type: string; channelTypes?: ChannelKind[]; options?: ModalOption[]; min?: number; max?: number };
        const values = given.selected?.[f.id] ?? [];
        if (!values.length && required) { missing.push(field); break; }
        const most = f.options ? (f.type === "checkboxes" ? f.max ?? f.options.length : f.max ?? 1) : f.max ?? 1;
        if (values.length) count(f.label, values.length, f.min ?? (required ? 1 : 0), most);
        if (f.options) {
          const bad = values.find(value => !f.options!.some(option => option.value === value));
          if (bad !== undefined) throw badRequest(`${f.label}: "${bad}" isn't one of its choices (${f.options.map(option => option.value).join(", ")})`);
          out.selected[f.id] = values;
        } else out.selected[f.id] = values.map((value, i) => previewPick(PICK_KINDS[f.type]!, value, `${f.label}[${i}]`, owner, picks, f.channelTypes));
      }
    }
  }
  // Nothing given at all: likely meant to open the form, which a preview can't show (only its submit).
  const empty = !Object.keys(given.fields ?? {}).length && !Object.keys(given.selected ?? {}).length && !Object.keys(given.checked ?? {}).length && !uploads.length;
  if (missing.length) throw badRequest(`The form needs ${missing.map(where).join(", ")}${empty ? ": it was submitted empty (a preview submits a form with its values; it can't show it open)" : ""}`);
  return {
    fields: out.fields,
    ...(Object.keys(out.selected).length ? { selected: out.selected } : {}),
    ...(Object.keys(out.checked).length ? { checked: out.checked } : {}),
    ...(Object.keys(out.files).length ? { files: out.files } : {}),
    ...found(picks.resolved),
  };
}

export const PAGE_PREVIEW_BUILD_MS = 30_000;
export const PAGE_PREVIEW_BUILDS = 8;
export const PAGE_PREVIEW_BUILDS_PER_MINUTE = 30;

/** Every bot operation of the web API and the builder's tools, always for the bot's owner. */
/** A draft preview's build, kept briefly for the same draft (docs/design/pages.md §11). */
type PagePreviewBuild = { expiresAt: number; build: ReturnType<Bots["bundle"]> };

export class Bots {
  private readonly deps: BotsDeps;
  /** The bots' test channels' transcripts. */
  readonly runs: PreviewRuns;
  /** Their schedules and alarms. */
  readonly schedules: PreviewSchedules;
  readonly webhooks: Webhooks;
  /** What they made of the test server (roles, channels, people's roles). */
  readonly server: PreviewServer;
  /** Their per-server profiles on the shared app. */
  readonly profiles: ServerProfiles;
  /** The shared app's own Discord user, camelBot (src/api/camel-bot.ts). */
  readonly camelBot: CamelBot;
  /** Bots' messages in previews (`as: "pip"`), counted as live routing counts them (src/discord/hear-bots.ts). */
  private readonly botChat = new BotChatBreaker({ tripped: () => {} });
  /** Each server's channel listing under way, by app (`guildChannels`): calls at the same time share it. */
  private readonly listings = new Map<string, ReturnType<Bots["listGuildChannels"]>>();
  /** Channel and role names for settings' pickers, by kind, app and server, for CONFIG_LABELS_MS (`labels`): names, never who may see them. */
  private readonly configLabels = new Map<string, { at: number; value: unknown[] }>();
  /**
   * A page call's picker check's last read of a server's channels or roles, by kind, app and server, or of one thread,
   * by id, app and server, and the threads route's last read of a server's active threads (`configThreads`), for
   * PICKER_REREAD_MS (`reread`), failed ones too.
   */
  private readonly pickerReads = new Map<string, { at: number; value: Promise<unknown>; pending: boolean }>();
  /** Member search answers by app, server and words, for MEMBER_SEARCH_MS (`configMembers`). */
  private readonly memberSearches = new Map<string, { at: number; value: Promise<ConfigMember[]> }>();
  /** Each bot's channel change under way (`bind`): the next waits for it, so none undoes another's. */
  private readonly binding = new Map<string, Promise<unknown>>();
  /** Draft-only builds, including in-flight compilation. Config, rights and names are read for every request. */
  private pagePreviewBuildMap?: Map<string, PagePreviewBuild>;
  /** Made on first use, so an object made from Bots.prototype (tests) has one too. */
  private get pagePreviewBuilds(): Map<string, PagePreviewBuild> { return this.pagePreviewBuildMap ??= new Map<string, PagePreviewBuild>(); }
  private pagePreviewTimer?: ReturnType<typeof setTimeout>;
  private pagePreviewBuildTimes?: Map<string, number[]>;
  constructor(deps: BotsDeps) {
    this.deps = deps;
    this.webhooks = deps.webhooks ?? new Webhooks(deps.db as import("pg").default.Pool, "https://bots.camelai.com");
    this.runs = deps.runs ?? new PreviewRuns(deps.db);
    this.schedules = new PreviewSchedules(deps.db);
    this.server = new PreviewServer(deps.db);
    this.profiles = deps.profiles ?? new ServerProfiles({ db: deps.db, rest: deps.rest });
    this.camelBot = new CamelBot(deps.rest);
  }

  /**
   * The bot, when `user` owns it; else not found (whether or not it exists), and for a shared bot's collaborator 403
   * owner_only: what only its owner may do (src/api/sharing.ts OWNER_ONLY) goes through here.
   */
  async owned(user: string, bot: string, sql?: Sql): Promise<{ bot: string; previewGeneration: number }> {
    const { rows } = await (sql ?? this.deps.db).query(`select bot, preview_generation, owner = $2 as mine from app_bots b where bot = $1 and ${workedBy("b", "$2")} ${sql ? "for update" : ""}`, [bot, user]);
    if (!rows[0]) throw notFound("No such bot");
    if (!rows[0].mine) throw ownerOnly("do that");
    return { bot, previewGeneration: rows[0].preview_generation };
  }

  /** The bot, when `user` may work on it: they own it, or it is shared and they collaborate on it; else not found. */
  async worked(user: string, bot: string, sql?: Sql): Promise<{ bot: string; previewGeneration: number; owner: string }> {
    const { rows } = await (sql ?? this.deps.db).query(`select bot, preview_generation, owner from app_bots b where bot = $1 and ${workedBy("b", "$2")} ${sql ? "for share of b" : ""}`, [bot, user]);
    if (!rows[0]) throw notFound("No such bot");
    return { bot, previewGeneration: rows[0].preview_generation, owner: rows[0].owner };
  }

  async list(user: string, only?: string, { ownServers = false, dashboard = false } = {}) {
    const transfers = await hasTransferSchema(this.deps.db);
    const { rows } = await this.deps.db.query(`
      -- The last event recorded before the last 24 hours: their uses are after it, read on bot_events_bot from there.
      with day as (select coalesce((select id from bot_events where at <= now() - interval '24 hours' order by at desc limit 1), 0) as after)
      select b.bot, d.name, coalesce(d.description, '') as description, b.avatar_emoji, b.avatar_color, b.picture_hash, b.paused, b.banned_at, b.voice, r.version, b.updated_at,
        (select ok from bot_events e where e.bot = b.bot order by e.id desc limit 1) as last_ok,
        -- When it was last used, and how often in the last 24 hours (LAST_USED_SQL): not what it ignored, nor most failures.
        (select e.at from bot_events e where e.bot = b.bot and ${LAST_USED_SQL("e")} order by e.id desc limit 1) as last_activity,
        (select count(*)::int from bot_events e where e.bot = b.bot and e.id > (select after from day) and e.at > now() - interval '24 hours'
          and ${LAST_USED_SQL("e")}) as uses_24h,
        v.manifest as released_manifest, v.pages as released_pages, v.blob_key as released_blob_key, (v.script is not null) as released_inline, v.source_hash, coalesce(b.saved_hash, $3) as draft_hash,
        b.repo_id, v.commit_sha, ${dashboard ? `${SMALL_ACTIVITY_GUILD} as small_guild,` : ""}
        a.application_id as app_id, a.name as app_name, a.avatar as app_avatar, a.bot_user_id as app_user, a.status as app_status,
        a.client_secret is not null as app_secret, a.status_detail as app_status_detail, a.gateway_state as app_gateway_state,
        a.gateway_detail as app_gateway_detail, a.gateway_since as app_gateway_since,
        case when a.status = 'needs_token' then floor(extract(epoch from (a.token_refused_at - a.token_at)) / 60)::int end as app_token_minutes,
        a.commands_problem_kind as app_commands_problem_kind, a.commands_problem as app_commands_problem,
        a.entry_point_command as app_entry_point, a.oauth_redirect as app_redirect, a.activity_seen_at is not null as app_activity_seen,
        v.handlers as released_handlers, ${DM_CHATS_SQL("d", "v", "b")} as chats_in_dms,
        sl.limits as safety_limits, sl.set_by as safety_set_by, sl.set_at as safety_set_at,
        sh.bot is not null as shared, b.owner, ou.name as owner_name,
        ${transfers ? "t.expires_at as transfer_until, t.to_person as transfer_to, tu.name as transfer_to_name" : "null as transfer_until"}
      from app_bots b join discord_bots d using (bot) left join bot_releases r using (bot) left join bot_safety_limits sl using (bot)
        left join bot_versions v on v.bot = r.bot and v.version = r.version left join discord_apps a on a.application_id = d.app
        left join bot_shares sh on sh.bot = b.bot left join users ou on ou.id = b.owner
        ${transfers ? `left join bot_transfers t on t.bot = b.bot and $1 in (t.from_owner, t.to_person) and ${liveTransfer}
        left join users tu on tu.id = t.to_person` : ""}
      -- Theirs, and the shared bots they collaborate on (src/api/sharing.ts).
      where ${workedBy("b", "$1")} and ($2::text is null or b.bot = $2) order by b.updated_at desc`, [user, only ?? null, TEMPLATE_HASH]);
    const ids = rows.map(row => row.bot);
    const { rows: bindings } = await this.deps.db.query(`
      select g.bot, g.guild, gu.name as guild_name, coalesce(gu.installed, false) as camel_installed, bound.channel, c.name as channel_name, g.all_channels, g.all_auto, g.all_joined,
        -- Someone else added it there with its public link (bot_public_servers): the same row GuildAccess.pageRights reads.
        ${otherServerSql("g.bot", "g.guild")} as other
      -- A server where it hears every channel is one binding, without a channel.
      from discord_bindings g cross join unnest(case when g.all_channels then array[null]::text[] else g.channels end) as bound (channel)
      left join discord_guilds gu on gu.guild = g.guild left join bot_channels c on c.channel = bound.channel
      where g.bot = any($1) order by g.guild, bound.channel`, [ids]);
    const notAdded = await this.notAdded(ids, ownServers);
    const { rows: schedulePauses } = await this.deps.db.query(`select p.bot, p.guild, p.name, p.reason, p.failures, p.paused_at
      from bot_schedule_pauses p where p.bot = any($1) and p.resumed_at is null
      ${ownServers ? `and not ${otherServerSql("p.bot", "p.guild")}` : ""} order by p.paused_at, p.name`, [ids]);
    const blobStore = this.deps.versions?.objects ?? getVersionBlobStore(this.deps.db);
    await Promise.all(rows.map(async row => {
      if (row.version !== null && !row.released_inline && row.released_blob_key && (dashboard || (row.app_id && row.released_manifest?.storage !== "server"))) {
        row.released_pages = await loadVersionPages(blobStore, { blob_key: row.released_blob_key, inline: row.released_inline, pages: row.released_pages });
      }
    }));
    const dashboards = new Map<string, { live: PageTree[]; ui?: BotManifest["ui"]; draft: boolean | null; smallGuild: string | null }>();
    if (dashboard) {
      await Promise.all(rows.map(async row => {
        const serverSettings = Object.values((row.released_manifest?.config ?? {}) as ConfigSchema).some(isServerField);
        const pages: PageTree[] = row.released_pages ?? (serverSettings ? compilePages({}, row.released_manifest).pages : []);
        const live = serverSettings ? pages : pages.filter(page => !isGeneratedPage(page));
        let draft: boolean | null = false;
        // One bot (open_bot, the setup tool) reads its draft's file names; a whole list keeps to what's live.
        if (!live.length && only && row.repo_id) {
          try {
            const listed = await this.deps.drafts.dashboardFiles(row.repo_id);
            draft = listed.hasPage;
          } catch (error) {
            // Unknown, not "no page": a hiccup must not tell camel-builder the bot needs one.
            draft = null;
            console.error(JSON.stringify({ type: "bot_draft_pages_failed", bot: row.bot, error: error instanceof Error ? error.message : String(error) }));
          }
        }
        dashboards.set(row.bot, { live, ui: row.released_manifest?.ui, draft, smallGuild: row.small_guild });
      }));
    }
    const draftChangedByBot = new Map<string, boolean>();
    const repoRows = rows.filter(row => row.repo_id && row.commit_sha);
    await Promise.all(repoRows.map(async row => {
      try {
        const changed = await this.deps.drafts.repoCodeChanged(row.repo_id, row.commit_sha, AbortSignal.timeout(5_000));
        draftChangedByBot.set(row.bot, changed);
      } catch {
        // Transient CamelFS error falls back to saved_hash vs source_hash below.
      }
    }));
    return rows.map(row => ({
      id: row.bot, name: row.name, description: row.description, avatarEmoji: row.avatar_emoji, avatarColor: row.avatar_color,
      // Its uploaded picture, on Camel's app (under its own app, the app's picture is its).
      picture: row.app_id ? null : pictureUrl(row.bot, row.picture_hash),
      status: row.paused ? "paused" : row.version === null ? "draft" : row.last_ok === false ? "error" : "live",
      // Banned by the team (src/app/bans.ts): always paused too.
      ...(row.banned_at ? { banned: true as const } : {}),
      releasedVersion: row.version,
      ...(dashboards.has(row.bot) ? { dashboard: dashboards.get(row.bot)! } : {}),
      ...(row.app_id && row.version !== null && row.released_manifest?.storage !== "server"
        && hasCustomPageForOthers(row.released_pages, row.released_manifest?.ui) ? { strangerPagesHidden: true } : {}),
      // Unreleased, or HEAD code tree differs from live release (O(1) tree hash + non-.md hash check), or source hash differs.
      draftChanged: row.version === null ? true
        : draftChangedByBot.has(row.bot) ? draftChangedByBot.get(row.bot)!
        : (row.source_hash === null || row.source_hash !== row.draft_hash),
      lastActivityAt: row.last_activity ? iso(row.last_activity) : null, usesLast24h: row.uses_24h,
      bindings: bindings.filter(binding => binding.bot === row.bot)
        .map(binding => ({
          guildId: binding.guild, guildName: binding.guild_name, channelId: binding.channel, channelName: binding.channel_name, camelInstalled: binding.camel_installed,
          ...(binding.all_channels ? { allChannels: true as const } : {}),
          // Every channel by the install (a voice bot): it reads none of them; once its live code would, its owner picks.
          ...(binding.all_channels && binding.all_auto ? { auto: true as const, ...(readsChannels(row.released_handlers) ? { pickChannels: true as const } : {}) } : {}),
          // Every channel because its own app joined the server: it hears them all, until someone picks channels there.
          ...(binding.all_channels && binding.all_joined ? { joined: true as const } : {}),
          // Someone else's server (its public link): the people who work on the bot have no owner's rights there.
          ...(binding.other ? { other: true as const } : {}),
        })),
      notAddedChannels: notAdded.get(row.bot) ?? [],
      pausedSchedules: schedulePauses.filter(pause => pause.bot === row.bot).map(pause => ({ name: pause.name, reason: pause.reason, failures: pause.failures, pausedAt: iso(pause.paused_at) })),
      app: row.app_id ? {
        id: row.app_id, name: row.app_name, avatarUrl: avatarUrl(row.app_user, row.app_avatar), status: row.app_status, oneScreenInstall: row.app_secret === true,
        ...(row.app_entry_point ? { entryPoint: row.app_entry_point } : {}),
        activity: activityChecklist({ entryPoint: row.app_entry_point ?? null, redirect: row.app_redirect, clientSecret: row.app_secret === true, seen: row.app_activity_seen === true }),
        ...(typeof row.app_token_minutes === "number" ? { tokenLastedMinutes: row.app_token_minutes } : {}),
        ...appHealth({
          applicationId: row.app_id, name: row.app_name, status: row.app_status, statusDetail: row.app_status_detail,
          gateway: row.app_gateway_state ? { state: row.app_gateway_state, detail: row.app_gateway_detail, since: row.app_gateway_since } : null,
          commandsProblem: row.app_commands_problem_kind ? { kind: row.app_commands_problem_kind, detail: row.app_commands_problem ?? "" } : null,
        }),
      } : null,
      chatsInDms: row.chats_in_dms,
      // River and Daniel are the voices they sound the same as; one since dropped from the list is the default's.
      voice: (row.voice && botVoice(row.voice)?.id) || DEFAULT_VOICE,
      ...(row.released_manifest?.voiceCharacter ? { voiceCharacter: row.released_manifest.voiceCharacter } : {}),
      ...(row.safety_limits ? { safetyLimits: { ...safetyLimitsFrom(row.safety_limits), setBy: row.safety_set_by, setAt: iso(row.safety_set_at) } } : {}),
      // A shared bot: whether the person owns it or collaborates on it, and whose it is. Absent for one nobody shared.
      ...(row.shared ? { sharing: { role: (row.owner === user ? "owner" : "collaborator") as BotRole, owner: row.owner as string, ownerName: (row.owner_name as string | null) ?? null,
        transfer: row.transfer_until ? {
          direction: row.owner === user ? "outgoing" : "incoming",
          person: row.owner === user ? { id: row.transfer_to, name: row.transfer_to_name } : { id: row.owner, name: row.owner_name },
          expiresAt: iso(row.transfer_until),
        } satisfies TransferSummary : null } } : {}),
      updatedAt: iso(row.updated_at),
    }));
  }

  /**
   * The channels each bot's live handlers tried to use in the last day though it isn't added there (the host's refusal,
   * src/discord/manage.ts notAddedMessage), most recent first: what its owner adds it to, or changes its code for.
   */
  private async notAdded(bots: string[], ownServers = false) {
    const found = new Map<string, Array<{ channelId: string; channelName: string | null; failures: number; lastAt: string }>>();
    if (!bots.length) return found;
    const { rows } = await this.deps.db.query(`
      select b.bot, e.error, count(*)::int as failures, max(e.at) as last_at
      from unnest($1::text[]) as b (bot)
        cross join lateral (select ok, error, at from bot_events e where e.bot = b.bot
          ${ownServers ? `and not ${otherServerSql("e.bot", "e.guild")}` : ""} order by e.id desc limit 200) e
      where not e.ok and e.at > now() - interval '1 day' and e.error like '%isn''t added to channel %'
      group by b.bot, e.error order by last_at desc`, [bots]);
    for (const row of rows) {
      const tried = notAddedChannel(row.error);
      if (!tried) continue;
      const list = found.get(row.bot) ?? [];
      const known = list.find(entry => entry.channelId === tried.channel);
      if (known) {
        known.failures += row.failures;
        known.channelName ??= tried.name;
      } else {
        list.push({ channelId: tried.channel, channelName: tried.name, failures: row.failures, lastAt: iso(row.last_at) });
      }
      found.set(row.bot, list);
    }
    for (const [bot, channels] of found) {
      const others = ownServers ? (await this.deps.db.query(`select c.channel from bot_channels c
        where c.channel = any($2) and ${otherServerSql("$1", "c.guild")}`, [bot, channels.map(channel => channel.channelId)])).rows : [];
      found.set(bot, channels.filter(channel => !others.some(row => row.channel === channel.channelId)).slice(0, 5));
    }
    return found;
  }

  async get(user: string, bot: string, options: { ownServers?: boolean; dashboard?: boolean } = {}) {
    const [found] = await this.list(user, bot, options);
    if (!found) throw notFound("No such bot");
    return found;
  }

  /**
   * A bot as the web app gets one (GET /api/bots/{id}, and what a change answers with): with `madeWith`, its "Made
   * with camelAI" line, while paid credits are on (src/app/made-with-off.ts). It reads the owner's wallet, so only these
   * answers have it; camel-builder's list asks for madeWithViews separately.
   */
  async withMadeWith<T extends { id: string }>(user: string, bot: T): Promise<T & { madeWith?: MadeWithView }> {
    if (!this.deps.madeWith) return bot;
    return { ...bot, madeWith: await this.deps.madeWith.view(user, bot.id) };
  }

  /** Made-with views for the caller's own bots; list_bots omits them if the read fails. */
  async madeWithViews(user: string, bots: readonly string[]): Promise<Map<string, Omit<MadeWithView, "storeUrl">>> {
    if (!this.deps.madeWith) return new Map();
    const views = await this.deps.madeWith.views(user, bots);
    return new Map([...views].map(([id, { storeUrl: _store, ...view }]) => [id, view]));
  }

  /**
   * Show its "Made with camelAI" line, or take it off (paid credits: src/app/made-with-off.ts). Off charges the first
   * 30 days without the plan (402 credits_short, nothing taken, when there aren't enough); on stops renewing. 503
   * while paid credits are off. `expect`: the price the page showed for off; another price now is 409 price_changed,
   * nothing charged.
   */
  async setMadeWith(user: string, bot: string, shown: boolean, expect?: MadeWithPrice) {
    await this.owned(user, bot);
    if (!this.deps.madeWith) throw new ApiError(503, "credits_unavailable", "Taking off “Made with camelAI” isn't offered on this server yet.");
    try { await this.deps.madeWith.set(user, bot, shown, expect); }
    catch (error) {
      if (error instanceof MadeWithCreditsShort) throw new ApiError(402, "credits_short", error.message);
      if (error instanceof MadeWithPriceChanged) throw new ApiError(409, "price_changed", error.message);
      throw error;
    }
    void opsEvent(this.deps.db, "bot_made_with_set", bot, { by: user, shown });
    await recordChange(this.deps.db, bot, user, "made_with", { shown });
    return this.withMadeWith(user, await this.get(user, bot));
  }

  pageMember(event: import("../types.ts").PageEvent, manifest: BotManifest, user: string) {
    return this.deps.dispatcher.pageMember(event, manifest, user);
  }

  setPageAuthorizer(authorize: (event: import("../types.ts").PageEvent, waitMs: number) => Promise<void>) {
    this.deps.dispatcher.authorizePage = authorize;
  }

  private expirePagePreviewBuilds() {
    for (const [key, entry] of this.pagePreviewBuilds) if (entry.expiresAt <= Date.now()) this.pagePreviewBuilds.delete(key);
  }
  private schedulePagePreviewBuilds() {
    if (this.pagePreviewTimer || !this.pagePreviewBuilds.size) return;
    const expiresAt = Math.min(...[...this.pagePreviewBuilds.values()].map(entry => entry.expiresAt));
    this.pagePreviewTimer = setTimeout(() => {
      this.pagePreviewTimer = undefined;
      this.expirePagePreviewBuilds();
      this.schedulePagePreviewBuilds();
    }, Math.max(1, expiresAt - Date.now()));
    this.pagePreviewTimer.unref?.();
  }
  private takePagePreviewBuild(owner: string, bot: string) {
    const now = Date.now(), since = now - 60_000;
    const accounts = this.pagePreviewBuildTimes ??= new Map<string, number[]>();
    for (const [owner, times] of accounts) if (times[times.length - 1]! <= since) accounts.delete(owner);
    const times = (accounts.get(owner) ?? []).filter(at => at > since);
    if (times.length >= PAGE_PREVIEW_BUILDS_PER_MINUTE) {
      const retryAfterMs = times[0]! + 60_000 - now;
      limitHit("page_preview_builds", bot, owner, PAGE_PREVIEW_BUILDS_PER_MINUTE);
      throw Object.assign(new ApiError(429, "page_rate_limited", "Too many previews at once. Try again in a few seconds.", undefined,
        Math.ceil(retryAfterMs / 1000)), { retryAfterMs });
    }
    times.push(now); accounts.set(owner, times);
  }
  private pagePreviewBuild(owner: string, bot: string, hash: string, generation: number, savedHash: string | null | undefined,
    files: Record<string, string>, supplied?: Extract<Awaited<ReturnType<Bots["bundle"]>>, { ok: true }>) {
    this.expirePagePreviewBuilds();
    const key = JSON.stringify([bot, hash, generation, savedHash]);
    const cached = this.pagePreviewBuilds.get(key);
    if (cached) {
      this.pagePreviewBuilds.delete(key); this.pagePreviewBuilds.set(key, cached);
      return cached.build;
    }
    if (!supplied) this.takePagePreviewBuild(owner, bot);
    const build = supplied ? Promise.resolve(supplied) : this.bundle(bot, files);
    const entry = { expiresAt: Date.now() + PAGE_PREVIEW_BUILD_MS, build };
    this.pagePreviewBuilds.set(key, entry);
    while (this.pagePreviewBuilds.size > PAGE_PREVIEW_BUILDS) this.pagePreviewBuilds.delete(this.pagePreviewBuilds.keys().next().value!);
    const discard = () => { if (this.pagePreviewBuilds.get(key) === entry) this.pagePreviewBuilds.delete(key); };
    // The same draft fails compilation the same way. Only transient bundle failures and thrown errors retry.
    void build.then(result => { if (!result.ok && result.transient) discard(); }, discard);
    this.schedulePagePreviewBuilds();
    return build;
  }

  /** Load a page build without allowing a preview to fall through to the release. */
  async pageBuild(user: string, bot: string, preview: boolean, guild: string | null, source?: { draft: Draft; build: Extract<Awaited<ReturnType<Bots["bundle"]>>, { ok: true }> }) {
    if (preview) {
      const { previewGeneration: generation, owner } = await this.worked(user, bot);
      const choices = await this.configGuildChoices(user, bot, true);
      guild ??= choices.guilds[0].id;
      this.checkConfigGuild(guild, choices.guilds);
      const revision = await this.pageRevision(bot);
      const draft = source?.draft ?? await reach(() => this.deps.drafts.read(bot));
      // Draft files live in camelRun. Keep only when this bot first had a page of its own, even before it is saved.
      if (!revision?.pageMadeAt && Object.keys(draft.files).some(path => path.startsWith("ui/"))) {
        await this.deps.db.query("update app_bots set page_made_at = now() where bot = $1 and page_made_at is null", [bot])
          .catch(error => console.error(JSON.stringify({ type: "bot_page_made_failed", bot, error: (error as Error).message })));
      }
      if (draft.problems.length) throw badRequest("Fix the draft before opening its preview");
      const hash = sourceHash(draft.files);
      const build = await this.pagePreviewBuild(owner, bot, hash, generation, revision?.savedHash, draft.files, source?.build);
      if (!build.ok) throw badRequest("Fix the draft before opening its preview");
      // Numeric on the wire for P5; include both draft content and reset generation.
      const version = parseInt(createHash("sha256").update(`${generation}:${hash}`).digest("hex").slice(0, 12), 16);
      const config = await new BotConfig(this.deps.db).snapshot(bot, previewConfigScope(generation), build.manifest.config, guild);
      return { ...build, version, config, guild: choices.guilds.find(choice => choice.id === guild)!, generation, savedHash: revision?.savedHash };
    }
    if (!guild) throw badRequest("Choose a server");
    const build = await this.deps.versions.releasedPage(bot);
    if (!build) throw notFound("This bot has no released page");
    const config = await new BotConfig(this.deps.db).snapshot(bot, "live", build.manifest.config, guild, true);
    return { ...build, config, guild: { id: guild, name: guild }, generation: undefined };
  }

  /**
   * The open draft against its isolated preview database, with the same authorization and read-only runtime as pages:
   * for its owner and a shared bot's collaborators (and its manager agent, as a brief's person), as the web's preview.
   */
  async previewUi(user: { id: string; name: string }, bot: string, input: PreviewUiInput, draft: Draft) {
    const { previewGeneration: generation, owner } = await this.worked(user.id, bot);
    const revision = await this.pageRevision(bot);
    // Builds count against the bot's owner, whoever asks, as pageBuild's do.
    const build = draft.problems.length ? { ok: false as const, problems: draft.problems }
      : await this.pagePreviewBuild(owner, bot, sourceHash(draft.files), generation, revision?.savedHash, draft.files);
    if (!build.ok) return { mode: "browserless" as const, as: input.as ?? "owner", compileErrors: build.problems, warnings: "warnings" in build ? build.warnings ?? [] : [],
      tree: null, data: [], dataErrors: [], callErrors: [], stepErrors: [], assertions: [], pages: [], outline: "Fix the compile errors before previewing this page." };
    const loaded = await this.pageBuild(user.id, bot, true, null, { draft, build });
    const persona = input.as ?? "owner";
    const viewer = previewPageViewer(persona, user);
    const result = await previewPage(input, { ...loaded, pages: build.pages }, bot, viewer, event => this.runPage(bot, user.id, loaded, event));
    return { ...result, compileErrors: [], warnings: build.warnings };
  }

  /** Only database metadata is read while a page owns a turn; never source or a bundle. */
  async pageRevision(bot: string) {
    const { rows: [row] } = await this.deps.db.query<{ generation: number; savedHash: string | null; version: number | null; pageMadeAt: Date | null }>(
      'select b.preview_generation as generation, b.saved_hash as "savedHash", b.page_made_at as "pageMadeAt", r.version from app_bots b left join bot_releases r on r.bot = b.bot where b.bot = $1', [bot]);
    return row;
  }

  async runPage(bot: string, user: string, build: { script: string; sourceMap?: string; manifest: BotManifest; generation: number } | { generation: undefined } | undefined, event: import("../types.ts").PageEvent) {
    if (event.call.preview) {
      if (build?.generation === undefined) throw new ApiError(409, "version_changed", "This page was updated. Reload");
      // Preview versions identify source + generation, not a released version number.
      const { version: _version, ...previewEvent } = event;
      return (await this.deps.dispatcher.preview({ bot, owner: user, store: previewStore(bot, build.generation),
        script: build.script, ...(build.sourceMap ? { sourceMap: build.sourceMap } : {}), manifest: build.manifest, event: previewEvent,
        preview: { generation: build.generation, code: "draft", actor: "person" } })).outcome;
    }
    const result = await this.deps.dispatcher.dispatch(event);
    if (!result.ran) throw new ApiError(result.reason === "version_changed" ? 409 : result.reason === "page_calls_queued" ? 429 : 503, ["version_changed", "page_calls_queued"].includes(result.reason) ? result.reason : "page_unavailable", "Reload the page and try again");
    return result.outcome;
  }

  /** Released controls, or the current draft's isolated preview controls. */
  async config(user: string, bot: string, preview = false, guild?: string) {
    // Its owner's or a collaborator's (a shared bot: they count as owners for its settings).
    const { previewGeneration } = await this.worked(user, bot);
    const { guilds } = await this.configGuildChoices(user, bot, preview);
    this.checkConfigGuild(guild, guilds);
    const declaration = preview ? await this.previewConfigDeclaration(bot, previewGeneration) : await liveConfigDeclaration(this.deps.db, bot);
    return { ...await new BotConfig(this.deps.db).read(bot, preview ? previewConfigScope(previewGeneration) : "live", declaration.schema, declaration.version, guild), guilds };
  }

  async testSettings(user: string, bot: string, forInstall = false) {
    await this.worked(user, bot);
    const live = await liveConfigDeclaration(this.deps.db, bot);
    // An install can publish the first version with settings. Use the same saved-code offer as the publish screen.
    if (forInstall && !Object.keys(live.schema).length) {
      const saved = await this.bundle(bot, await this.sources(bot));
      return saved.ok ? testSettings(this.deps.db, bot, { ...live, schema: saved.manifest.config ?? {} }) : [];
    }
    return testSettings(this.deps.db, bot, live);
  }

  async copyInstallTestSettings(user: string, bot: string, keys: string[], hash: string): Promise<"copied" | "live"> {
    try {
      await this.setConfig(user, bot, { keys, hash });
      return "copied";
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "config_conflict") throw error;
      // The first attempt or a separate save may have put these settings live. Check with the release held in place.
      const live = await transaction(this.deps.db, async sql => testSettingsAreLive(sql, bot, await liveConfigDeclaration(sql, bot), keys));
      if (!live) throw error;
      return "live";
    }
  }

  private checkConfigGuild(guild: string | undefined, guilds: Array<{ id: string; name: string }>) {
    if (guild === undefined) return;
    if (!/^\d{15,21}$/.test(guild)) throw badRequest("Choose a valid server for these settings");
    if (!guilds.some(choice => choice.id === guild)) throw notFound("The bot is not installed in that server");
  }

  private async configGuildChoices(user: string, bot: string, preview: boolean) {
    if (!preview) {
      const others = new Set((await this.deps.db.query("select guild from bot_public_servers where bot = $1", [bot])).rows.map(row => row.guild));
      return { guilds: (await configGuilds(this.deps.db, bot)).filter(guild => !others.has(guild.id)), selection: null };
    }
    const selection = this.deps.copies ? JSON.stringify(await previewCopySelection(this.deps.db, user, bot)) : null;
    const copied = await this.deps.copies?.read(user, bot).catch(() => null);
    if (selection !== null && JSON.stringify(await previewCopySelection(this.deps.db, user, bot)) !== selection) {
      throw new ApiError(409, "config_conflict", "The preview server changed. Reload the settings and try again.");
    }
    return { guilds: [{ id: copied?.copy?.guild ?? PREVIEW_GUILD, name: copied?.copy?.server.name ?? "Test server" }], selection };
  }

  /** Pictures use the page preview's test server, including a copied server, without compiling the draft. */
  async pagePictureGuild(user: string, bot: string): Promise<string> {
    await this.worked(user, bot);
    return (await this.configGuildChoices(user, bot, true)).guilds[0].id;
  }

  private async previewConfigDeclaration(bot: string, generation: number) {
    // camelRun failing is reach's 503; Drafts.read keeps its own 413 as problems, which is the 400 below.
    const draft = await reach(() => this.deps.drafts.read(bot));
    if (draft.problems.length) throw badRequest("Fix the draft before configuring its preview");
    const bundled = await this.bundle(bot, draft.files);
    if (!bundled.ok) throw badRequest(bundled.problems.map(problem => problem.message).join("; "));
    const hash = sourceHash(draft.files);
    return { schema: bundled.manifest.config ?? {}, version: `preview:${generation}:${hash}`, sourceHash: hash, notify: false };
  }

  /** `inServer`: asked only for a refusal, whether the owner is in that server now (GuildAccess.inServer), so it may name its channels. */
  async setConfig(user: string, bot: string, patch: ConfigEdit, preview = false, guild?: string, inServer?: () => Promise<boolean>) {
    const { previewGeneration } = await this.worked(user, bot);
    let { guilds, selection } = await this.configGuildChoices(user, bot, preview);
    this.checkConfigGuild(guild, guilds);
    // The draft is read once before the transaction, so an edit after that read is not detected (mounted-volume
    // writes never took the bot lock).
    const draft = preview ? await this.previewConfigDeclaration(bot, previewGeneration) : null;
    if (!preview && guild && "values" in patch) await this.checkLiveConfigTargets(bot, guild, patch, inServer);
    const saved = await new BotConfig(this.deps.db).update({
      bot, actor: { kind: "camel", id: user, rights: "owner" }, scope: preview ? previewConfigScope(previewGeneration) : "live", patch, guild,
      declaration: async sql => {
        if (!preview && guild) {
          // Use the transaction's connection and keep the selected binding from being deleted until commit.
          guilds = await configGuilds(sql, bot, true);
          this.checkConfigGuild(guild, guilds);
        }
        if (!draft) return liveConfigDeclaration(sql, bot);
        const { rows: [current] } = await sql.query("select preview_generation from app_bots where bot = $1", [bot]);
        if (current.preview_generation !== previewGeneration) throw new ApiError(409, "config_conflict", "Preview data was reset. Reload settings.");
        if (selection !== null && JSON.stringify(await previewCopySelection(sql, user, bot, true)) !== selection) {
          throw new ApiError(409, "config_conflict", "The preview server changed. Reload the settings and try again.");
        }
        return { ...draft, activeGuilds: guilds.map(choice => choice.id) };
      },
    });
    // A preview's settings are its test data: only the live ones are a change to the bot.
    if (!preview) {
      const detail = "values" in patch ? { fields: Object.keys(patch.values), ...(patch.resetAll ? { reset: true } : {}) } : { fields: copyKeys(patch) };
      await recordChange(this.deps.db, bot, user, "settings", { ...(guild ? { guild } : {}), ...detail });
    }
    return { ...saved, guilds };
  }

  /**
   * `checkConfigTargets` for a save of a live server's settings, against the released schema the save names (a save
   * naming another is refused as a conflict by BotConfig.update anyway).
   */
  async checkLiveConfigTargets(bot: string, guild: string, patch: ConfigPatch, detailed?: () => Promise<boolean>): Promise<void> {
    const declaration = await liveConfigDeclaration(this.deps.db, bot);
    if (declaration.version !== patch.schemaVersion || !Object.values(declaration.schema).some(isPickerField)) return;
    const stored = patch.resetAll ? {} : await new BotConfig(this.deps.db).stored(bot, "live", guild);
    await this.checkConfigTargets(bot, guild, declaration.schema, patch.values, stored, detailed);
  }

  /**
   * Who changed what on the bot, newest first, a page at a time (src/api/bot-changes.ts, botHistory): for its owner and
   * its editors (404 for anyone else, as the bot's other reads).
   */
  async history(user: string, bot: string, cursor?: string) {
    if (cursor !== undefined && !/^\d{1,18}$/.test(cursor)) throw badRequest("cursor: the previous page's nextCursor");
    const access = await botAccess(this.deps.db, user, bot);
    if (!access) throw notFound("No such bot");
    return botHistory(this.deps.db, user, access, { cursor });
  }

  /** Record a change to the bot made outside these methods (its webhooks, its own app's settings): src/api/bot-changes.ts. */
  changed(bot: string, person: string, kind: BotChangeKind, detail: Record<string, unknown> | null = null): Promise<void> {
    return recordChange(this.deps.db, bot, person, kind, detail);
  }

  /** A bot's secrets for its page: names and when each was set, never a value. */
  async secrets(user: string, bot: string) {
    return transaction(this.deps.db, async sql => {
      const { owner } = await this.worked(user, bot, sql);
      const { secrets } = this.deps;
      return { secrets: secrets ? await secrets.list(bot, owner === user ? undefined : user, sql) : [],
        max: SECRET_LIMITS.count, available: !!secrets, ...(owner !== user && { mine: true as const }) };
    });
  }

  /** Add a secret, or give one a new value; what's wrong with it is a 400 (or a 409 past the count). */
  async setSecret(user: string, bot: string, name: string, value: string | undefined, hosts?: string[], inBody?: boolean): Promise<SecretListing> {
    await this.owned(user, bot);
    let saved: SecretListing;
    try { saved = await this.secretsOn().set(bot, name, value, hosts, inBody, user); }
    catch (error) {
      if (error instanceof SecretError && error.code === "owner_only") throw ownerOnly("change secrets");
      if (error instanceof SecretError) throw new ApiError(error.code === "too_many" ? 409 : 400, error.code, error.message);
      throw error;
    }
    // Its name and the hosts it may go to, never its value.
    await recordChange(this.deps.db, bot, user, "secret_set", { name, ...(hosts ? { hosts } : {}) });
    return saved;
  }

  async removeSecret(user: string, bot: string, name: string, approvedAt?: Date): Promise<void> {
    await this.worked(user, bot);
    const secrets = this.secretsOn();
    try {
      if (!await secrets.remove(bot, name, approvedAt, user)) throw notFound(`${bot} has no secret ${name}`);
    } catch (error) {
      if (error instanceof SecretError && error.code === "secret_changed") throw new ApiError(409, error.code, error.message);
      throw error;
    }
    await recordChange(this.deps.db, bot, user, "secret_removed", { name });
  }

  /** A bot's secrets' names (camel-builder's view: never a value), by bot. */
  secretNames(bots: readonly string[]): Promise<Map<string, string[]>> {
    return this.deps.secrets ? this.deps.secrets.namesOf(bots) : Promise.resolve(new Map());
  }

  private secretsOn(): BotSecrets {
    if (!this.deps.secrets) throw new ApiError(503, "secrets_unavailable", "Secrets are not set up on this camel-bots server");
    return this.deps.secrets;
  }

  /** Whether a bot chats in DMs now (BotDirectory.dmChats: on the camel app, released with `dmChat`, not paused). */
  dmChats(bot: string): Promise<boolean> {
    return this.deps.admin.directory.dmChats(bot);
  }

  /**
   * A bot from the template: on Camel's app with the name its owner picked (free among their bots), or with `appId`
   * under one of their own apps from the start (ready, and running no other bot), named after the app. Such a bot is
   * never on Camel's app: its profile is made under the app, so no server's names constrain it.
   */
  async create(user: string, input: { name?: string; description: string; avatarEmoji?: string; avatarColor?: string; picture?: string; appId?: string }) {
    if (containsToken(input.description)) throw new ApiError(400, "token_in_text", TOKEN_IN_PUBLIC_TEXT);
    // An uploaded picture is a bot on Camel's app's: under its own app, the app's picture is its picture.
    if (input.picture !== undefined && input.appId) throw new ApiError(409, "own_app", "Under its own Discord app, a bot's picture is the app's: change it with PATCH /api/apps/{id}.");
    const picture = input.picture === undefined ? null : parseImage(input.picture, "avatar");
    let name: string;
    if (input.appId) {
      const app = await this.apps().owned(user, input.appId).catch(error => { throw this.conflict(error); });
      if (app.status !== "ready") throw this.conflict(new AppUnavailable(app.applicationId, app.status));
      if (app.bot) throw new ApiError(409, "conflict", "That Discord application already runs another bot. Move that one back first.");
      name = uniqueName(nameFromApp(app.name), await this.otherNames(user));
    } else {
      if (input.name === undefined) throw badRequest("Give either name (a bot on the camel app) or appId (a bot under your own Discord app)");
      await this.nameFree(user, input.name);
      name = input.name;
    }
    const bot = `b${randomBytes(8).toString("hex")}`;
    // Its own row first: should anything after fail for good, the bot is its owner's to see and delete, and no profile
    // holds an app without an owner.
    const columns: Record<string, unknown> = {
      bot, owner: user, server_storage_required: true, ...(input.avatarEmoji ? { avatar_emoji: input.avatarEmoji } : {}), ...(input.avatarColor ? { avatar_color: input.avatarColor } : {}),
      ...(picture ? { picture: picture.bytes, picture_type: picture.type, picture_hash: picture.hash } : {}),
    };
    await this.deps.db.query(`insert into app_bots (${Object.keys(columns).join(", ")}) values (${Object.keys(columns).map((_, at) => `$${at + 1}`).join(", ")})`, Object.values(columns));
    try {
      // A new profile, under its app from the start (no guild or release yet: nothing to check or register).
      await this.deps.admin.directory.createBot({ id: bot, name, description: input.description, ...(input.appId ? { app: input.appId } : {}) });
      // Under its app, the app's commands become its (none: nothing is released), as a move onto it does.
      if (input.appId) await releaseBot(this.deps.admin, bot, null);
    } catch (error) {
      // Undone. It has no server and no release, so it has no commands anywhere: its profile and row are all there is
      // (removeBot would ask Discord again, which may be what failed). The row's files go with it.
      await this.deps.admin.directory.removeBot(bot)
        .then(() => this.deps.db.query("delete from app_bots where bot = $1", [bot]))
        .catch(cleanup => console.error(JSON.stringify({ type: "bot_create_cleanup_failed", bot, error: (cleanup as Error).message })));
      throw this.refused(error, bot);
    }
    if (input.appId) await this.madeWith(input.appId);
    await recordChange(this.deps.db, bot, user, "created", { name, ...(input.appId ? { app: input.appId } : {}) });
    await this.deps.onCreate?.(bot, user);
    return this.get(user, bot);
  }

  /**
   * A new name only for a bot on Camel's app (free among the owner's bots): under its own app, it has the app's. So is an
   * uploaded picture (`picture`; null: its emoji again). `avatarColor` null: its emoji's own colour. Its picture is one
   * choice, the latest: an emoji or a colour picked without a picture replaces an uploaded one.
   */
  async update(user: string, bot: string, input: { name?: string; description?: string; avatarEmoji?: string; avatarColor?: string | null; picture?: string | null; paused?: boolean; resumeSchedule?: string; voice?: string }) {
    // Its owner's or a collaborator's (a shared bot): a new name must be free among its owner's bots.
    const { owner } = await this.worked(user, bot);
    // A banned bot (src/app/bans.ts) stays off. Renames and pictures are still allowed.
    if (input.paused === false || input.resumeSchedule !== undefined) await assertBotNotBanned(this.deps.db, bot);
    const voice = input.voice === undefined ? undefined : botVoice(input.voice)?.id;
    if (input.voice !== undefined && !voice) throw badRequest(`voice: one of ${VOICE_LIST}`);
    if (input.description !== undefined && containsToken(input.description)) throw new ApiError(400, "token_in_text", TOKEN_IN_PUBLIC_TEXT);
    if (input.picture !== undefined && (await this.deps.admin.directory.bot(bot))?.app) {
      throw new ApiError(409, "own_app", "This bot runs under its own Discord app, whose picture it has everywhere: change it in Settings.");
    }
    const picture = input.picture == null ? null : parseImage(input.picture, "avatar");
    // An emoji (or its colour) picked now is its picture: an uploaded one goes.
    const pictureChanges = input.picture !== undefined || input.avatarEmoji !== undefined || input.avatarColor !== undefined;
    // What it was, for the change log (src/api/bot-changes.ts).
    const { rows: [before] } = await this.deps.db.query<{ avatar_emoji: string | null; avatar_color: string | null; picture_hash: string | null; paused: boolean; voice: string | null }>(
      "select avatar_emoji, avatar_color, picture_hash, paused, voice from app_bots where bot = $1", [bot]);
    let renamed: { from: string; to: string } | undefined;
    let described = false;
    if (input.name !== undefined || input.description !== undefined) {
      // Reject a combined rename and resume before changing the Discord profile.
      if (before?.paused && input.paused === false) await this.deps.tierGates?.assertCanUnpauseBot(owner, bot, this.deps.db, user);
      const current = (await this.deps.admin.directory.bot(bot))!;
      renamed = input.name === undefined ? undefined : fromTo(current.name, input.name);
      described = input.description !== undefined && input.description !== (current.description ?? "");
      if (input.name !== undefined && input.name !== current.name) {
        if (current.app) throw new ApiError(409, "name_from_app", `${current.name} runs under its own Discord app, so its name comes from the app's. Rename the app instead.`);
        const reserved = PUBLIC_RESERVED_NAMES.has(input.name.toLowerCase()), camel = camelLookingName(input.name);
        if ((reserved || camel) && (await this.deps.db.query('select 1 where exists (select 1 from bot_public_links where bot = $1 and "on") or exists (select 1 from bot_public_servers where bot = $1)', [bot])).rowCount) {
          // A camel-looking name can't come to a live link by a rename either (S4's rule; T1).
          throw new ApiError(409, "name_reserved", reserved ? PUBLIC_NAME_RESERVED : OWN_APP_PUBLIC_NAME_RESERVED);
        }
        await this.nameFree(owner, input.name, bot, current.name);
      }
      try { await saveBotProfile(this.deps.admin, { ...current, ...(input.name !== undefined ? { name: input.name } : {}), ...(input.description !== undefined ? { description: input.description } : {}) }); }
      catch (error) { throw this.conflict(error); }
      // Recorded now: a resume refused below (another bot took the owner's last live place meanwhile) leaves the new
      // name, and the change log says so.
      if (renamed) await recordChange(this.deps.db, bot, user, "renamed", { name: renamed });
      if (described) await recordChange(this.deps.db, bot, user, "description");
    }
    const update = async (sql: Db | Sql) => {
      await sql.query(`
        update app_bots set avatar_emoji = coalesce($2, avatar_emoji), paused = case when banned_at is not null then true else coalesce($3, paused) end,
          avatar_color = case when $4 then $5 else avatar_color end,
          picture = case when $6 then $7::bytea else picture end, picture_type = case when $6 then $8 else picture_type end,
          picture_hash = case when $6 then $9 else picture_hash end, voice = coalesce($10, voice), updated_at = now()
        where bot = $1`,
        [bot, input.avatarEmoji ?? null, input.paused ?? null, input.avatarColor !== undefined, input.avatarColor ?? null,
          pictureChanges, picture?.bytes ?? null, picture?.type ?? null, picture?.hash ?? null, voice ?? null]);
    };
    const gates = this.deps.tierGates;
    if (input.paused === false && gates?.enabled) {
      await transaction(this.deps.db, async sql => {
        const { rows: [current] } = await sql.query("select owner, paused from app_bots where bot = $1 for no key update", [bot]);
        if (current?.paused && gates.covered(current.owner)) {
          await lockLiveBots(sql, current.owner);
          await gates.assertCanUnpauseBot(current.owner, bot, sql, user);
        }
        await update(sql);
      });
    } else await update(this.deps.db);
    if (input.paused === false || input.resumeSchedule !== undefined) {
      await transaction(this.deps.db, async sql => {
        await sql.query("select bot from bot_releases where bot = $1 for update", [bot]);
        await resumeSchedules(sql, bot, input.paused === false ? null : input.resumeSchedule!, "owner");
      });
    }
    if (before && pictureChanges) {
      // The emoji stays unless one is picked; an uploaded picture shows by its hash's start.
      const hash = (value: string | null | undefined) => value ? value.slice(0, 12) : null;
      const emoji = fromTo(before.avatar_emoji, input.avatarEmoji ?? before.avatar_emoji);
      const color = input.avatarColor === undefined ? undefined : fromTo(before.avatar_color, input.avatarColor);
      const uploaded = fromTo(hash(before.picture_hash), hash(picture?.hash));
      if (emoji || color || uploaded) await recordChange(this.deps.db, bot, user, "picture", { emoji, color, uploaded });
    }
    if (before && voice !== undefined && voice !== before.voice) await recordChange(this.deps.db, bot, user, "voice", { voice: { from: before.voice, to: voice } });
    if (before && input.paused !== undefined && input.paused !== before.paused) await recordChange(this.deps.db, bot, user, input.paused ? "paused" : "resumed");
    if (input.resumeSchedule !== undefined && input.paused !== false) await recordChange(this.deps.db, bot, user, "schedule_resumed", { schedule: input.resumeSchedule });
    return this.get(user, bot);
  }

  /**
   * Its safety limits (src/shared/safety-limits.ts), for this bot alone: its owner or an editor, signed in, sets them (camel-builder
   * has no tool for it). Kept with who set them and when, and every change in bot_safety_limit_changes; all at their
   * defaults, the bot is back on them. The host reads them at its next event's first moderation action.
   */
  async setSafetyLimits(user: string, bot: string, input: SafetyLimits) {
    await this.worked(user, bot);
    const problem = safetyLimitsProblem(input, Boolean((await this.deps.admin.directory.bot(bot))?.app));
    if (problem) throw badRequest(problem);
    const limits = safetyLimitsChanged(input) ? { moderationPerMinute: input.moderationPerMinute, queue: input.queue, breaker: { ...input.breaker } } : null;
    await transaction(this.deps.db, async sql => {
      if (limits) {
        await sql.query(`insert into bot_safety_limits (bot, limits, set_by) values ($1, $2, $3)
          on conflict (bot) do update set limits = excluded.limits, set_by = excluded.set_by, set_at = now()`, [bot, JSON.stringify(limits), user]);
      } else {
        await sql.query("delete from bot_safety_limits where bot = $1", [bot]);
      }
      await sql.query("insert into bot_safety_limit_changes (bot, limits, set_by) values ($1, $2, $3)", [bot, limits && JSON.stringify(limits), user]);
    });
    console.log(JSON.stringify({ type: "bot_safety_limits", bot, user, raised: limits ? raisedText(limits) : null }));
    await recordChange(this.deps.db, bot, user, "safety_limits", { raised: limits ? raisedText(limits) : "back to the defaults" });
    return this.get(user, bot);
  }

  /** A bot's public picture by its hash: an image of its server profile, or the picture uploaded for it in Camel. */
  async pictureFile(bot: string, hash: string): Promise<{ bytes: Buffer; type: string } | null> {
    return retrying(async () => {
      const profile = await this.profiles.picture(bot, hash);
      if (profile) return profile;
      const { rows } = await this.deps.db.query("select picture, picture_type from app_bots where bot = $1 and picture_hash = $2", [bot, hash]);
      return rows[0] ? { bytes: rows[0].picture, type: rows[0].picture_type } : null;
    });
  }

  // Its profile in Discord's servers (src/discord/server-profiles.ts): on Camel's app every camel bot in a server is one
  // member there, so a server shows one bot's profile at a time, its identity bot's.

  /** The bot's profile, and each server it is in: whose profile that server shows, the other camel bots there, and how applying went. */
  async serverProfile(user: string, bot: string) {
    const { owner } = await this.worked(user, bot);
    return { profile: await this.profiles.get(bot), servers: await this.profiles.servers(bot, owner) };
  }

  /** A server profile is only available on Camel's app. Check before sending the person to its Picture row. */
  async requireServerProfile(user: string, bot: string) {
    await this.worked(user, bot);
    if ((await this.deps.admin.directory.bot(bot))?.app) {
      throw new ApiError(409, "own_app", "This bot runs under its own Discord app, whose name and picture it has everywhere: change them in Settings.");
    }
  }

  async saveServerProfile(user: string, bot: string, input: ProfileInput | null) {
    await this.requireServerProfile(user, bot);
    const text = `${input?.displayName ?? ""} ${input?.bio ?? ""}`;
    if (containsToken(text)) throw new ApiError(400, "token_in_text", TOKEN_IN_PUBLIC_TEXT);
    // Removing its look is about Discord only: its servers show camelBot, and its picture in Camel (Settings' Picture,
    // the one place for it) stays as it is.
    const shownBefore = input?.displayName !== undefined ? (await this.profiles.get(bot))?.displayName ?? null : undefined;
    let shown: string | null | undefined;
    if (input === null) await this.profiles.clear(bot);
    else shown = (await this.profiles.save(bot, user, input))?.displayName ?? null;
    const fields = input === null ? null : Object.keys(input).filter(key => input[key as keyof ProfileInput] !== undefined);
    void opsEvent(this.deps.db, "bot_profile_set", bot, { by: user, fields: fields ?? "cleared" });
    // Its display name by value (a name); the About me and pictures by which changed only.
    await recordChange(this.deps.db, bot, user, "look", fields ? { fields, displayName: shownBefore === undefined ? undefined : fromTo(shownBefore, shown ?? null) } : { cleared: true });
    return this.serverProfile(user, bot);
  }

  /**
   * Delete a bot: its commands leave every guild, and its versions, schedules, files, databases, logs and events go. The
   * days it was in use and the day it went live stay for the team's retention figures, anonymized within a watcher round
   * (keepDeletedBot, then rollUpBots: no id, no owner, days only; the team's bots' go). Its id and name stay 48 hours in
   * deleted_bots, with `via` (its page, or camel-builder's delete_bot), for its owner's camel-builder (`deleted`).
   */
  async remove(user: string, bot: string, via: DeletedBot["via"]) {
    // Claim the deletion as the current owner before any destructive work. A transfer locks the same row.
    const { previewGeneration } = await transaction(this.deps.db, async sql => {
      const access = await this.owned(user, bot, sql);
      await assertBotNotBanned(sql, bot);
      await sql.query("savepoint deletion_note");
      try {
        await sql.query(`with pruned as (delete from deleted_bots where deleted_at < now() - interval '${DELETED_KEEP}')
          insert into deleted_bots (bot, owner, name, via)
          select $1, $2, coalesce((select name from discord_bots where bot = $1), $1), $3 on conflict (bot) do nothing`, [bot, user, via]);
      } catch (error) {
        await sql.query("rollback to savepoint deletion_note");
        console.error(JSON.stringify({ type: "deleted_bot_note_failed", bot, error: (error as Error).message }));
      }
      if (await hasTransferSchema(this.deps.db, sql)) {
        await sql.query("update app_bots set deleting_at = now() where bot = $1", [bot]);
        await sql.query("update bot_transfers set ended_at = now(), outcome = 'cancelled' where bot = $1 and ended_at is null", [bot]);
      }
      return access;
    });
    try { await this.erase(bot, previewGeneration); }
    catch (error) {
      if (await hasTransferSchema(this.deps.db)) await this.deps.db.query("update app_bots set deleting_at = null where bot = $1", [bot]);
      await this.deps.db.query("delete from deleted_bots where bot = $1 and exists (select 1 from discord_bots where bot = $1)", [bot])
        .catch(undo => console.error(JSON.stringify({ type: "deleted_bot_note_failed", bot, error: (undo as Error).message })));
      throw error;
    }
  }

  /** Everything of a bot's, in the order a failure can be asked again (remove). */
  private async erase(bot: string, previewGeneration: number) {
    await this.deps.onDelete?.(bot).catch(error => console.error(JSON.stringify({ type: "builder_delete_failed", bot, error: (error as Error).message })));
    await removeBot(this.deps.admin, bot);
    // Its live and preview databases, before its row: a failure leaves the bot to delete again (destroy is idempotent).
    await this.deps.dispatcher.destroy(bot);
    await this.deps.dispatcher.destroy(previewStore(bot, previewGeneration));
    await this.deps.previewFiles?.drop(bot);
    // Its voice recordings, at camelRun (their audio) and here.
    await this.deps.voice?.forgetRecordings(bot);
    await this.deps.db.query("delete from bot_schedules where bot = $1", [bot]);
    // The Twitch channels it heard (camel's subscriptions nobody else wants go at the next reconcile).
    await this.deps.db.query("delete from twitch_follows where bot = $1", [bot]);
    // What its events held (src/ops/heal.ts), kept 3 days for a fix: there's nothing to fix now.
    await this.deps.db.query("delete from bot_event_payloads where bot = $1", [bot]);
    // Its self-healing attempts (their diffs are its code).
    await this.deps.db.query("delete from heal_attempts where bot = $1", [bot]);
    // Its logs (what its code logged, message text included) and its events' rows (who, where, an error's text).
    await this.deps.db.query("delete from bot_logs where bot = $1", [bot]);
    // Who changed what on it (src/api/bot-changes.ts).
    await this.deps.db.query("delete from bot_changes where bot = $1", [bot]);
    // Its test channel's counts stay for the dashboard, with nothing left saying whose (src/app/test-server-counts.ts).
    await forgetTestServerBot(this.deps.db, bot);
    // Its days in use (those no rollup has read yet too) and its life, marked deleted, before the events and versions
    // they come from go: a failure here fails the delete, which can be asked again. The next rollup anonymizes them.
    await keepDeletedBot(this.deps.db, bot);
    await deleteBotEventHistory(this.deps.db, bot);
    // Its secrets (the foreign key would take them with app_bots' row too).
    await this.deps.db.query("delete from bot_secrets where bot = $1", [bot]);
    await this.deps.db.query("delete from bot_releases where bot = $1", [bot]);
    await this.deps.db.query("delete from bot_versions where bot = $1", [bot]);
    await this.deps.imageAssets?.removeAll(bot);
    await this.deps.db.query("delete from bot_image_assets where bot_id = $1", [bot]);
    await this.deps.db.query("delete from app_bots where bot = $1", [bot]);
    await deleteBotVersionBlobs(this.deps.versions?.objects ?? getVersionBlobStore(this.deps.db), bot);
  }

  /**
   * The owner's bots deleted in the last DELETED_KEEP, newest first (`ref`: only the one with that id or name), for
   * camel-builder: a bot it asks about that is gone was deleted by the person, not lost.
   */
  async deleted(owner: string, ref?: string): Promise<DeletedBot[]> {
    const { rows } = await this.deps.db.query(`
      select bot, name, via, deleted_at from deleted_bots
      where owner = $1 and deleted_at > now() - interval '${DELETED_KEEP}' and ($2::text is null or bot = $2 or name = lower($2))
      order by deleted_at desc, bot`, [owner, ref ?? null]);
    return rows.map(deletedOf);
  }

  /**
   * The owner's bots deleted on their pages that camel-builder wasn't told of yet, oldest first: marked told as they are
   * read, so each leads one message only, whichever place it comes from.
   */
  async untoldDeleted(owner: string): Promise<DeletedBot[]> {
    const { rows } = await this.deps.db.query(`
      update deleted_bots set told_at = now()
      where owner = $1 and via = 'page' and told_at is null and deleted_at > now() - interval '${DELETED_KEEP}'
      returning bot, name, via, deleted_at`, [owner]);
    return rows.map(deletedOf).sort((a, b) => a.deletedAt.localeCompare(b.deletedAt) || a.id.localeCompare(b.id));
  }

  /**
   * Run the bot under one of its owner's own Discord apps, where it takes the app's name, or back under the shared camel
   * app (null), where it keeps the name it has.
   */
  async move(user: string, bot: string, app: string | null) {
    await this.owned(user, bot);
    await assertBotNotBanned(this.deps.db, bot);
    const was = await this.deps.admin.directory.bot(bot);
    const left = was?.app ?? null;
    if (app) {
      const record = await this.apps().owned(user, app).catch(error => { throw this.conflict(error); });
      if (record.bot && record.bot !== bot) throw new ApiError(409, "conflict", "That Discord application already runs another bot. Move that one back first.");
    } else {
      // Back on the camel app, the name it took from its own app becomes its command there: not a known one. What to
      // do instead: rename the app (its name follows), or, for an app deleted on Discord, remove it (it's renamed).
      const current = await this.deps.admin.directory.bot(bot);
      const known = current?.app ? knownNameRefusal(current.name) : null;
      if (!known && current?.app && camelLookingName(current.name)
        && (await this.deps.db.query('select 1 where exists (select 1 from bot_public_links where bot = $1 and "on") or exists (select 1 from bot_public_servers where bot = $1)', [bot])).rowCount) {
        // Its link is on: back on Camel's app, a camel-looking name would be its page's (S4; T1).
        throw new ApiError(409, "name_reserved", `${OWN_APP_PUBLIC_NAME_RESERVED} Rename your bot in Settings first. That renames your Discord app too.`);
      }
      if (known) {
        const gone = (await this.apps().get(user, current!.app!))?.status === "deleted";
        // "Remove app…" is the button on the bot's page while its app is deleted on Discord (web: problems.tsx).
        throw new ApiError(409, "known_name", gone
          ? `Your Discord app was deleted. Click Remove app on your bot's page to move it back to Camel's app. ${current!.name} is ${known.is}, so your bot gets a new one, which you can change in Settings.`
          : `${current!.name} is ${known.is}, so Camel's app can't use it. Rename your bot in Settings first. That renames your Discord app too.`);
      }
    }
    try { await moveBot(this.deps.admin, bot, app, user); }
    catch (error) {
      // Under the app all the same when only a sync after the move failed (moving it there again resyncs): it takes the
      // app's name. Nothing changes when it never got there.
      if (app) await this.nameAfterApp(user, bot, app, { keep: false }).catch(rename => console.error(JSON.stringify({ type: "bot_rename_failed", bot, error: (rename as Error).message })));
      // Back on the camel app it clashes in one of its servers: say how to get past it. Only its name (its app's) can
      // change by renaming the app; a prefix overlap or a full server needs it out of that server.
      if (!app && error instanceof BindingConflict && error.collision) {
        const fix = error.collision === "name" ? "Rename its Discord app first (its name follows the app's), or take it out of that server" : "Take it out of that server first";
        throw new ApiError(409, "conflict", `It can't go back to Camel's app: ${error.message}. ${fix}, then move it back.`);
      }
      throw this.refused(error, bot);
    }
    // Renamed once it is under the app, where no guild's other bots constrain its name.
    if (app) await this.nameAfterApp(user, bot, app, { keep: false });
    if (app) await this.madeWith(app);
    // The app it left runs no camel bot now: its made-with line goes (when its token doesn't work, with the next one).
    if (left && left !== app) await this.apps().removeMadeWith(left);
    await this.deps.db.query("update app_bots set updated_at = now() where bot = $1", [bot]);
    const moved = await this.get(user, bot);
    // "camel": Camel's own app. Under its own app it takes the app's name.
    await recordChange(this.deps.db, bot, user, "app_moved", { app: fromTo(left ?? "camel", app ?? "camel"), name: was ? fromTo(was.name, moved.name) : undefined });
    return moved;
  }

  /** Register the bot's released commands again where it runs (after its app got a working token back). */
  async resyncCommands(bot: string) {
    await releaseBot(this.deps.admin, bot, await this.deps.admin.directory.manifest(bot));
  }

  // Names: a bot's name is unique among its owner's bots, and under its own app it is made from the app's name.

  /**
   * A new name for a bot (made, or renamed): 409 name_taken when another of the owner's bots (not `except`) is called
   * `name`; 409 known_name for a popular bot's name, or Discord's or camel's own (known-names.ts); 400 for a name
   * shaped like a bot's id. A bot that has a known name already (`current`) keeps it, however it's written.
   */
  private async nameFree(user: string, name: string, except?: string, current?: string) {
    if (BOT_ID_SHAPE.test(name)) throw new ApiError(400, "invalid_request", `${name} looks like a bot's id (b and 16 hex digits). Pick another name.`);
    const known = newNameRefusal(name, current);
    if (known) throw new ApiError(409, "known_name", known.text);
    if ((await this.otherNames(user, except)).includes(name)) throw new ApiError(409, "name_taken", `You already have a bot called ${name}. Pick another name.`);
  }

  /** `base`, or the first of `base-2`, `base-3`, … that none of the owner's bots is called. */
  async freeName(user: string, base: string): Promise<string> {
    return uniqueName(base, await this.otherNames(user));
  }

  private async otherNames(user: string, except?: string): Promise<string[]> {
    const { rows } = await this.deps.db.query("select d.name from app_bots b join discord_bots d using (bot) where b.owner = $1 and b.bot is distinct from $2", [user, except ?? null]);
    return rows.map(row => row.name);
  }

  /**
   * Name a bot under its own app after the app's name as it is now (`nameFromApp`, numbered when another of the owner's
   * bots has that name). With `keep`, a name already made from it stays: the base itself, or `base-2`, … while another
   * of the owner's bots still has the base (once that one is free, the bot takes it). Nothing changes unless the bot is
   * still under that app: a move may have come in between. Returns its old name when it changed.
   */
  private async nameAfterApp(user: string, bot: string, app: string, { keep }: { keep: boolean }): Promise<string | null> {
    const [current, record] = await Promise.all([this.deps.admin.directory.bot(bot), this.apps().get(user, app)]);
    if (!current || current.app !== app || !record) return null;
    const base = nameFromApp(record.name);
    const others = await this.otherNames(user, bot);
    if (keep && (current.name === base || (isNameFrom(current.name, base) && others.includes(base)))) return null;
    const name = uniqueName(base, others);
    if (name === current.name) return null;
    try { await saveBotProfile(this.deps.admin, { ...current, name }); }
    catch (error) { throw this.conflict(error); }
    return current.name;
  }

  // The owner's own Discord apps, where a change touches the bot one runs: the bot follows its app's name.

  private apps() {
    if (!this.deps.admin.apps) throw new ApiError(503, "apps_unavailable", "Bring-your-own Discord apps are not configured on this server");
    return this.deps.admin.apps;
  }

  /**
   * A camel bot now runs under the app: its About me on Discord gets the made-with line (src/shared/made-with.ts). A
   * failure doesn't undo anything: it's logged, and the next save of the app's profile adds the line.
   */
  private async madeWith(app: string): Promise<void> {
    await this.apps().addMadeWith(app)
      .catch(error => console.error(JSON.stringify({ type: "app_made_with_failed", app, error: (error as Error).message })));
  }

  /** After its name may have changed on Discord: the bot the app runs, if any, follows it. */
  private async appNamed(user: string, record: AppRecord): Promise<AppRecord> {
    if (record.bot) await this.nameAfterApp(user, record.bot, record.applicationId, { keep: true });
    return record;
  }

  /**
   * Its own install link (the portal's, the Add App button) adds its bot with its bot's permissions, the basic ones
   * while it runs none (DiscordApps.syncInstallLink: quiet, never throws).
   */
  private async installLink(record: AppRecord): Promise<void> {
    const manifest = record.bot ? await this.deps.admin.directory.manifest(record.bot) : null;
    await this.apps().syncInstallLink(record.applicationId, botPermissions(manifest), { userInstall: manifest?.commands?.some(command => command.userInstall === true) === true });
  }

  /** Connect an app with its bot token (or connect it again, reading its name from Discord). */
  async connectApp(user: string, token: string) {
    const record = await this.apps().connect(user, token);
    await this.installLink(record);
    // An app connected again while it runs a bot: that bot's new token (never the token).
    if (record.bot) await recordChange(this.deps.db, record.bot, user, "app_token", { app: record.applicationId });
    return this.appNamed(user, record);
  }

  /** Give a connected app a new token: commands released meanwhile reach it now. */
  async replaceAppToken(user: string, app: string, token: string) {
    const apps = this.apps();
    await apps.owned(user, app);
    const record = await apps.connect(user, token, app);
    if (record.bot) await recordChange(this.deps.db, record.bot, user, "app_token", { app });
    // Its commands and install link (syncApp) with the bot's.
    if (record.bot) await this.resyncCommands(record.bot);
    else {
      await this.installLink(record);
      // No camel bot runs under it: a made-with line its old token couldn't take off goes now.
      await apps.removeMadeWith(app);
    }
    return this.appNamed(user, record);
  }

  /** Change what Discord shows for the app: its name, avatar, banner, description or presence. */
  async updateApp(user: string, app: string, input: AppProfileInput) {
    const apps = this.apps();
    // Its bot's name before (the bot's follows the app's), for the change log.
    const named = input.name === undefined ? null : await apps.get(user, app).catch(() => null);
    const nameBefore = named?.bot ? (await this.deps.admin.directory.bot(named.bot))?.name ?? null : null;
    let record: AppRecord;
    try { record = await apps.updateProfile(user, app, input); }
    catch (error) {
      // A later part (its description) can fail after Discord took the new name: the bot follows the name all the same.
      if (input.name !== undefined) {
        await apps.get(user, app).then(now => now && this.appNamed(user, now))
          .catch(rename => console.error(JSON.stringify({ type: "bot_rename_failed", app, error: (rename as Error).message })));
      }
      throw error;
    }
    const updated = await this.appNamed(user, record);
    if (record.bot) {
      const fields = Object.keys(input).filter(key => key !== "name" && input[key as keyof AppProfileInput] !== undefined);
      const nameAfter = input.name === undefined ? null : (await this.deps.admin.directory.bot(record.bot))?.name ?? null;
      const renamed = nameBefore !== null && nameAfter !== null ? fromTo(nameBefore, nameAfter) : undefined;
      if (renamed) await recordChange(this.deps.db, record.bot, user, "renamed", { name: renamed, app });
      if (fields.length) await recordChange(this.deps.db, record.bot, user, "app_profile", { app, fields });
    }
    return updated;
  }

  /**
   * Remove one of the owner's own apps: one deleted on Discord, or one they no longer want. A bot it runs leaves it
   * first, back on the camel app in no server (its channels were the app's servers), keeping its code, versions, data
   * and history; then the app goes (its commands and endpoint cleared while its token still works), which frees its
   * place among the owner's apps. Its gateway closes at the next reconcile. Returns the bot that left it, if any.
   */
  async removeApp(user: string, app: string): Promise<{ bot: { id: string; name: string; renamedFrom?: string; renamed?: string } | null; madeWith: MadeWithRemoval }> {
    const apps = this.apps();
    const record = await apps.owned(user, app);
    let bot: { id: string; name: string; renamedFrom?: string; renamed?: string } | null = null;
    if (record.bot) {
      const profile = await this.deps.admin.directory.bot(record.bot);
      await this.deps.admin.directory.leaveApp(record.bot, { app, owner: user }).catch(error => { throw this.conflict(error); });
      await this.deps.db.query("update app_bots set updated_at = now() where bot = $1", [record.bot]);
      bot = { id: record.bot, name: profile?.name ?? record.bot };
      // Its name came from its app's. On the camel app it's its command, so a known one (a popular bot's: an app
      // called MEE6) gives way to one made from what it does. It's in no server now, so nothing else changes.
      // A camel-looking one too (T1): its link may still be on, and on Camel's app it would be its page's name.
      const known = profile ? knownNameRefusal(profile.name) : null;
      const camel = !known && !!profile && camelLookingName(profile.name);
      const left = known || camel ? await this.deps.admin.directory.bot(record.bot) : null;
      if ((known || camel) && left) {
        const name = uniqueName(nameFromWords(left.description ?? ""), await this.otherNames(user, record.bot));
        try {
          await saveBotProfile(this.deps.admin, { ...left, name });
          // In the same words as the web app's notice (problems.tsx), for camel-builder to pass on.
          const why = known ? `${left.name} is ${known.is}` : `${left.name} looks like camelBot's name`;
          bot = { id: record.bot, name, renamedFrom: left.name, renamed: `${why}, so on Camel's app your bot is now ${name}, and its command is /${name}. You can change it in Settings.` };
        } catch (error) {
          console.error(JSON.stringify({ type: "bot_rename_failed", bot: record.bot, error: (error as Error).message }));
        }
      }
    }
    const { madeWith } = await apps.remove(user, app);
    console.log(JSON.stringify({ type: "app_removed", app, status: record.status, bot: bot?.id ?? null, madeWith }));
    if (bot) await recordChange(this.deps.db, bot.id, user, "app_removed", { app, name: bot.renamedFrom ? fromTo(bot.renamedFrom, bot.name) : undefined });
    return { bot, madeWith };
  }

  /** Read the app's profile, intents and Activity setup from Discord again. */
  async refreshApp(user: string, app: string) {
    return this.appNamed(user, await this.apps().refresh(user, app));
  }

  private conflict(error: unknown) { return conflictError(error); }

  private refused(error: unknown, bot: string) { return refusalError(error, bot); }

  // The saved code (the builder saves it; the web app reads it).

  async files(bot: string) {
    if (typeof this.deps.drafts.listFiles === "function") {
      return this.deps.drafts.listFiles(bot);
    }
    const files = await this.saved(bot);
    return Object.keys(files).sort().map(path => ({ path, size: Buffer.byteLength(files[path]) }));
  }

  async readFile(bot: string, path: string) {
    const clean = filePath(path);
    if (typeof this.deps.drafts.readFile === "function") {
      const read = await this.deps.drafts.readFile(bot, clean);
      if (!read) throw notFound(`No file ${path}`);
      return { path, content: read.content };
    }
    const content = (await this.saved(bot))[clean];
    if (content === undefined) throw notFound(`No file ${path}`);
    return { path, content };
  }

  /** The saved code's files, notes included: its snapshot's, read from camelRun (the template, never saved). */
  private async saved(bot: string): Promise<Record<string, string>> {
    return (await this.deps.drafts.saved(bot)).files;
  }

  /**
   * What publishing now would release: the next version's number, the code files (notes left out) the saved code adds,
   * changes or removes since the live version (all of them when nothing is live, or the live one's sources were not
   * kept), and the commands it adds and removes.
   */
  async changes(bot: string) {
    const [{ rows: [liveRow] }, { rows: [nextRow] }] = await Promise.all([
      this.deps.db.query<{ version: number | null; label: string | null; manifest: BotManifest | null; commit_sha: string | null; snapshot: string | null; repo_id: string | null }>(`
        select r.version, v.label, v.manifest, v.commit_sha, v.snapshot, b.repo_id
        from app_bots b left join bot_releases r using (bot) left join bot_versions v on v.bot = r.bot and v.version = r.version
        where b.bot = $1`, [bot]),
      this.deps.db.query("select coalesce(max(version), 0) + 1 as next from bot_versions where bot = $1", [bot]),
    ]);
    const version: number | null = liveRow?.version ?? null;
    const released: BotManifest | undefined = version === null ? undefined : (liveRow?.manifest ?? undefined);
    const next = nextRow.next as number;

    const liveCommit = liveRow?.commit_sha && !liveRow.commit_sha.startsWith("snap_")
      ? liveRow.commit_sha
      : liveRow?.snapshot && !liveRow.snapshot.startsWith("snap_")
        ? liveRow.snapshot
        : null;

    let files: Array<{ path: string; change: "added" | "changed" | "removed" }> | null = null;
    if (liveRow?.repo_id && version !== null && liveCommit) {
      const repoId = liveRow.repo_id;
      try {
        const diff = await this.deps.drafts.diffRepo(repoId, { from: liveCommit, to: MAIN_REF, statOnly: true });
        files = [];
        for (const entry of diff.files) {
          const p = entry.path.replace(/^\/+/, "");
          if (p.endsWith(".md")) continue;
          try { filePath(p); } catch { continue; }
          files.push({
            path: p,
            change: entry.status === "added" ? "added" : entry.status === "deleted" ? "removed" : "changed",
          });
        }
        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 501 || status === 405) {
          // Fallback to zero-blob `ls` hash comparison when `/diff` is unavailable.
          const client = this.deps.drafts.repoClient;
          if (client) {
            try {
              const [headLs, liveLs] = await Promise.all([
                reach(() => client.ls(repoId, { recursive: true })),
                reach(() => client.ls(repoId, { at: liveCommit, recursive: true })),
              ]);
              const toCodeHashes = (entries: typeof headLs.entries) => {
                const map: Record<string, string> = Object.create(null);
                for (const entry of entries) {
                  if (entry.type !== "file") continue;
                  const p = entry.path.replace(/^\/+/, "");
                  if (p.endsWith(".md")) continue;
                  try { filePath(p); map[p] = entry.hash; } catch {}
                }
                return map;
              };
              const headHashes = toCodeHashes(headLs.entries);
              const liveHashes = toCodeHashes(liveLs.entries);
              files = [];
              for (const path of [...new Set([...Object.keys(headHashes), ...Object.keys(liveHashes)])].sort()) {
                if (!(path in liveHashes)) files.push({ path, change: "added" });
                else if (!(path in headHashes)) files.push({ path, change: "removed" });
                else if (liveHashes[path] !== headHashes[path]) files.push({ path, change: "changed" });
              }
            } catch {}
          }
        } else {
          throw error;
        }
      }
    }

    // Fast path: live version matches HEAD code identically -> reuse live manifest without readAll or bundle.
    if (files !== null && files.length === 0 && released) {
      const capabilities = CAPABILITIES.filter(name => released[name] === true).map(name => ({ name, added: false }));
      // The saved code is the live code: its settings are the live bot's, so none are offered.
      return { live: version, liveLabel: liveRow?.label ?? null, nextVersion: next, files, capabilities, commands: { added: [], removed: [] }, testSettings: [] };
    }

    const saved = await this.sources(bot);
    if (files === null) {
      const liveFiles = version === null
        ? null
        : await this.deps.drafts.version(bot, version).catch(error => (error as { status?: number }).status === 410 ? null : Promise.reject(error));
      const before = Object.fromEntries(Object.entries(liveFiles ?? {}).filter(([path]) => !path.endsWith(".md")));
      files = [];
      for (const path of [...new Set([...Object.keys(saved), ...Object.keys(before)])].sort()) {
        if (!(path in before)) files.push({ path, change: "added" });
        else if (!(path in saved)) files.push({ path, change: "removed" });
        else if (before[path] !== saved[path]) files.push({ path, change: "changed" });
      }
    }
    // What it asks of Discord (the manifest's capabilities, CAPABILITIES): the person approves these by publishing.
    const bundled = await this.bundle(bot, saved).catch(() => null);
    const capabilities = bundled?.ok
      ? CAPABILITIES.filter(name => bundled.manifest[name] === true).map(name => ({ name, added: released?.[name] !== true }))
      : [];
    // The commands people gain and lose, by the manifests' names: none said when either manifest can't be read.
    const commands = { added: [] as string[], removed: [] as string[] };
    if (bundled?.ok && (version === null || released !== undefined)) {
      const [now, before] = [bundled.manifest, released].map(manifest => (manifest?.commands ?? []).map(command => commandPath(command)));
      commands.added = now.filter(name => !before.includes(name));
      commands.removed = before.filter(name => !now.includes(name));
    }
    const schema = bundled?.ok && bundled.manifest.config;
    const settings = schema && !Object.keys(released?.config ?? {}).length
      ? await testSettings(this.deps.db, bot, { schema, version: String(next) })
      : [];
    return { live: version, liveLabel: version === null ? null : (liveRow?.label ?? null), nextVersion: next, files, capabilities, commands, testSettings: settings };
  }

  /** The saved code's sources (its notes left out). */
  private async sources(bot: string): Promise<Record<string, string>> {
    return Object.fromEntries(Object.entries(await this.saved(bot)).filter(([path]) => !path.endsWith(".md")));
  }

  /** HEAD may already contain the proposed files. Only accepted drafts and the live release supply existing pages. */
  private async checkPageTier(bot: string, paths: readonly string[], actor?: string) {
    const gates = this.deps.tierGates;
    if (!gates?.enabled || !paths.length) return;
    const db = this.deps.db;
    const { rows: [state] } = await db.query(`select b.owner, b.repo_id, b.saved_snapshot, v.pages, v.blob_key,
      (v.script is not null) as inline from app_bots b left join bot_releases r using (bot)
      left join bot_versions v on v.bot = r.bot and v.version = r.version where b.bot = $1`, [bot]);
    if (!state || !gates.covered(state.owner)) return;
    const existing = new Set<string>();
    const livePages = await loadVersionPages(getVersionBlobStore(db), { pages: state.pages, inline: state.inline, blob_key: state.blob_key });
    for (const page of livePages ?? []) if (!isGeneratedPage(page)) existing.add(`ui/${page.id}.tsx`);
    if (state.repo_id && state.saved_snapshot && !state.saved_snapshot.startsWith("snap_")) {
      const saved = await reach(() => this.deps.drafts.repoClient.ls(state.repo_id, { at: state.saved_snapshot, glob: "ui/*.tsx" }, AbortSignal.timeout(5_000)));
      for (const entry of saved.entries) if (entry.type === "file") existing.add(entry.path.replace(/^\/+/, ""));
    }
    await gates.assertCanAddCustomPages(state.owner, bot, paths, existing, actor);
    return existing;
  }

  /**
   * Make a draft the builder published (`snapshot`, of its volume at `seq`, checked clean) the bot's code: what the web
   * app shows, a preview of the owner's runs and a release bundles. Only the snapshot's id is recorded (and its
   * sources' hash): camelRun keeps the files. A save of an older snapshot than the saved code's (two saves crossing)
   * changes nothing: `saved` false.
   */
  async saveDraft(bot: string, files: Record<string, string>, snapshot: { id: string; seq?: number; commit?: string }, by?: string): Promise<{ saved: boolean; files: string[] }> {
    const existingPages = await this.checkPageTier(bot, customPagePaths(files), by);
    const built = await this.bundle(bot, files, existingPages);
    if (!built.ok) throw badRequest(built.problems.map(problem => problem.message).join("; "));
    const steps = await this.stepsProblem(bot, built.manifest);
    if (steps) throw badRequest(steps);
    const hash = sourceHash(files);
    const isCommit = typeof snapshot.commit === "string" || snapshot.seq === undefined;
    const { rowCount } = isCommit
      ? await this.deps.db.query(`
          update app_bots set saved_snapshot = $2, saved_hash = $3, saved_at = now(), updated_at = now(),
            server_storage_required = server_storage_required or $4,
            page_made_at = case when $5 then coalesce(page_made_at, now()) else page_made_at end
          where bot = $1 and (not server_storage_required or $4)`,
          [bot, snapshot.commit ?? snapshot.id, hash, built.manifest.storage === "server", Object.keys(files).some(path => path.startsWith("ui/"))])
      : await this.deps.db.query(`
          update app_bots set saved_snapshot = $2, saved_seq = $3, saved_hash = $4, saved_at = now(), updated_at = now(),
            server_storage_required = server_storage_required or $5,
            page_made_at = case when $6 then coalesce(page_made_at, now()) else page_made_at end
          where bot = $1 and (saved_seq is null or saved_seq <= $3)
            and (not server_storage_required or $5)`, [bot, snapshot.id, snapshot.seq, hash, built.manifest.storage === "server", Object.keys(files).some(path => path.startsWith("ui/"))]);
    const saved = !!rowCount;
    // Its sources' hash, as bot_versions.source_hash has it once released: never the code.
    if (saved) await recordChange(this.deps.db, bot, by, "code_saved", { hash: hash.slice(0, 12), files: Object.keys(files).length });
    return { saved, files: Object.keys(files).sort() };
  }

  /**
   * What runs live, read now: the released version (null: never released) and whether it matches HEAD / saved code.
   */
  async live(bot: string): Promise<{ releasedVersion: number | null; savedIsLive: boolean }> {
    const { rows: [row] } = await this.deps.db.query(`
      select r.version, b.repo_id, v.commit_sha, v.source_hash is not null and v.source_hash = b.saved_hash as same
      from app_bots b left join bot_releases r using (bot) left join bot_versions v on v.bot = r.bot and v.version = r.version
      where b.bot = $1`, [bot]);
    if (!row || row.version === null) return { releasedVersion: null, savedIsLive: false };
    if (row.repo_id && row.commit_sha) {
      try {
        const changed = await this.deps.drafts.repoCodeChanged(row.repo_id, row.commit_sha, AbortSignal.timeout(5_000));
        return { releasedVersion: row.version, savedIsLive: !changed };
      } catch {}
    }
    return { releasedVersion: row.version, savedIsLive: !!row.same };
  }

  /** Bundle the draft: its script, manifest and handlers, or what is wrong. */
  async bundle(bot: string, sources?: Record<string, string>, existingPages?: ReadonlySet<string>): Promise<{ ok: true; script: string; sourceMap?: string; manifest: BotManifest; handlers: HandlerName[]; pages: PageTree[]; warnings: string[] } | { ok: false; problems: BundleError["problems"]; transient?: true; warnings?: string[]; built?: { script: string; manifest: BotManifest; handlers: HandlerName[] } }> {
    try {
      const files = sources ?? await this.saved(bot);
      const pool = this.deps.pool;
      const builds = this.deps.builds as unknown as Builds | undefined;
      const bundled = await bundleBot(codeOf(files), ENTRY, { ...(pool ? { pool } : {}), ...(builds ? { builds } : {}) });
      const storageProblem = bot && await this.storageProblem(bot, bundled.manifest);
      if (storageProblem) return { ok: false, problems: [{ file: ENTRY, message: storageProblem }] };
      const compiled = compilePages(files, bundled.manifest, { existingPages });
      const warnings = [...compiled.warnings, ...uiWarnings(bundled.manifest.ui)];
      if (compiled.problems.length) return { ok: false, problems: compiled.problems, warnings, built: bundled };
      return { ok: true, ...bundled, pages: compiled.pages, warnings };
    } catch (error) {
      if (error instanceof BundleError || (error instanceof Error && error.name === "BundleError" && Array.isArray((error as { problems?: unknown }).problems))) {
        const problems = (error as BundleError).problems;
        return { ok: false, problems,
          ...(/^(The bot does not load|The check took too long)(:|$)/.test(error.message) ? { transient: true as const } : {}) };
      }
      throw error;
    }
  }

  /** Once a bot uses separate server databases, saving or rolling back must not join them again. */
  private async storageProblem(bot: string, manifest: BotManifest): Promise<string | null> {
    if (manifest.storage === "server") return null;
    const { rows: [state] } = await this.deps.db.query(`select server_storage_required or exists (
      select 1 from bot_versions where bot = $1 and manifest ->> 'storage' = 'server'
    ) as required from app_bots where bot = $1`, [bot]);
    return state?.required
      ? "This change would mix data from different servers. Keep each server's data separate."
      : null;
  }

  /**
   * Its databases already ran the live version's steps (manifest.migrations, sharedMigrations): a version that drops or
   * changes one fails every event (src/app/migration-steps.ts). Saving, checking, releasing and rolling back refuse it,
   * in words camel-builder can act on; previews don't (their databases never ran them). Only the live version counts,
   * so older history that already conflicts never blocks a bot, unless the live version's own events say its steps
   * aren't what a database holds (below).
   */
  private async stepsProblem(bot: string, manifest: BotManifest, subject?: string): Promise<string | null> {
    const { rows: [live] } = await this.deps.db.query(`select v.version, v.manifest->>'storage' as storage, v.manifest->'migrations' as migrations,
      v.manifest->'sharedMigrations' as shared from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1`, [bot]);
    if (!live || (!Array.isArray(live.migrations) && !Array.isArray(live.shared))) return null;
    const liveSteps = stepsRow(live);
    // When the live version's latest events that run a database's steps all failed on them (a step SQLite refused, or a
    // list that conflicts with what the database ran), its list isn't what that database holds. Then the newest
    // version whose events ran past that database's steps stands in for it: its whole list ran there. So the fix (a
    // changed step, going back) passes, and what would still fail there (the live version's own list among them) is
    // refused; nothing is when no version's events did. Per database, as each event runs them (RAN_PAST): a
    // server-storage bot's ok events without a server ran only the bot-wide database's steps. The bot's newest 500
    // events, so a long history costs nothing here.
    const { rows: [ran] } = await this.deps.db.query(`select bool_or(${RAN_PAST.server}) as server, bool_or(${RAN_PAST.base}) as base,
      count(guild)::int as server_events, count(*)::int as base_events
      from (select ok, error, version, guild from bot_events where bot = $1 order by id desc limit 500) e where version = $2`, [bot, live.version]);
    const waived = (role: StepsRole) => ran?.[`${role}_events`] > 0 && !ran[role];
    if (!waived("server") && !waived("base")) return migrationStepsProblem({ version: live.version, manifest: liveSteps }, manifest, subject);
    const problems: string[] = [];
    for (const role of ["server", "base"] as const) {
      if (stepsOf(liveSteps)[role] === null) continue;
      let kept: Parameters<typeof migrationStepsProblem>[0] = { version: live.version, manifest: stepsFor(liveSteps, role) };
      if (waived(role)) {
        const { rows: [clean] } = await this.deps.db.query(`select v.version, v.manifest->>'storage' as storage, v.manifest->'migrations' as migrations,
          v.manifest->'sharedMigrations' as shared from bot_versions v where v.bot = $1 and v.version = (select max(version) from bot_events
            where bot = $1 and version <> $2 and (${RAN_PAST[role]}))`, [bot, live.version]);
        kept = clean ? { version: clean.version, manifest: stepsFor(liveSteps, role, stepsOf(stepsRow(clean))[role] ?? []) } : null;
      }
      const found = migrationStepsProblem(kept, manifest, subject);
      if (found) problems.push(found);
    }
    return problems.length ? problems.join(" ") : null;
  }

  /** Typecheck the draft's files: what the compiler says, or the limit the check ran into. */
  private async types(sources: Record<string, string>): Promise<BundleError["problems"]> {
    try {
      return this.deps.builds ? await this.deps.builds.typecheck(sources) : await typecheck(sources);
    } catch (error) {
      if (error instanceof BundleError || (error instanceof Error && error.name === "BundleError" && Array.isArray((error as { problems?: unknown }).problems))) {
        return (error as BundleError).problems;
      }
      throw error;
    }
  }

  /**
   * Bundle and typecheck the saved code, or a draft of the builder's (against the bot SDK, src/runtime/bot-sdk.d.ts):
   * its manifest and handlers when it bundles, and every problem either finds. Type errors fail the check but not a
   * preview, which only needs it to run.
   */
  async check(bot: string, draft?: Draft) {
    const files = draft ?? { files: await this.saved(bot), problems: [], ignored: [] };
    const checked = await this.checkDraft(files, bot);
    const storageProblem = checked.manifest && await publicStorageProblem(this.deps.db, bot, checked.manifest);
    if (storageProblem) return { ...checked, ok: false, problems: [...checked.problems, { message: storageProblem }] };
    const warnings = [...(checked.warnings ?? []), ...await this.botWarnings(bot, checked, files.files)];
    return { ...checked, ...(warnings.length ? { warnings } : {}) };
  }

  /** What check and save warn of that depends on the bot's place and live data, for its checked code. */
  async botWarnings(bot: string, checked: { handlers?: string[]; manifest?: BotManifest }, files: Record<string, string>): Promise<string[]> {
    const code = codeOf(files);
    const warnings = [
      ...crowdWarnings(checked.handlers, code, await this.channelCompany(bot)),
      ...sharedAppWarnings(checked.manifest, !!(await this.deps.admin.directory.bot(bot))?.app),
    ];
    const schema = draftSchema(code);
    const pairs = schemaCandidates(schema);
    if (pairs.length) {
      const missing = await this.liveMissing(bot, pairs.slice(0, LIVE_SCHEMA_PAIRS));
      if (missing?.size) warnings.push(...liveSchemaWarnings(schema, missing));
    }
    return warnings;
  }

  /**
   * Which of the draft's declared columns (lowercase pairs) the live database's existing tables lack, when it answers
   * promptly: a warning must not hold up check or save. Null when the bot has never been released, or no answer came.
   * A bot with per-server storage (`storage: "server"`) is read in its shared database only, not each server's: those
   * get the platform's migrations (docs/design/server-storage.md).
   */
  private async liveMissing(bot: string, pairs: Array<[string, string]>): Promise<Map<string, Set<string>> | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + LIVE_SCHEMA_WAIT_MS;
    try {
      const read = async (): Promise<Map<string, Set<string>> | null> => {
        const released = await this.deps.db.query("select 1 from bot_releases where bot = $1", [bot]);
        if (!released.rowCount) return null;
        // Despite its name, previewQuery reads any store on its owner node, in an event rolled back afterwards: the
        // live store is the bot's id (as Dispatcher.exportDatabase opens it). With a deadline it waits as background
        // work (the bot's commands and buttons go ahead of it) and leaves the line when check stops waiting.
        const found = await this.deps.dispatcher.previewQuery({ store: bot, sql: missingColumnsSql(pairs.length), params: pairs.flat(), deadline });
        const missing = new Map<string, Set<string>>();
        for (const [table, column] of found.rows) {
          const name = String(table), columns = missing.get(name) ?? new Set<string>();
          columns.add(String(column));
          missing.set(name, columns);
        }
        return missing;
      };
      return await Promise.race([read(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), LIVE_SCHEMA_WAIT_MS); })]);
    } catch (error) {
      // Its turn not coming by the deadline is the timeout, said by the bot's line (TurnExpired): not a failure.
      if (Date.now() < deadline) console.error(JSON.stringify({ type: "live_schema_failed", bot, error: error instanceof Error ? error.message : String(error) }));
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The other released camel-app bots answering messages (their code has a `message` handler, or isn't known) in a
   * channel a camel-app bot is in, by name: what crowdWarnings warns of.
   */
  async channelCompany(bot: string): Promise<string[]> {
    const { rows } = await this.deps.db.query(`
      select distinct d2.name from discord_bindings me join discord_bots d using (bot)
      join discord_bindings o on o.guild = me.guild and o.bot <> me.bot and (o.channels && me.channels or o.all_channels or me.all_channels)
      join discord_bots d2 on d2.bot = o.bot and d2.app is null
      left join bot_releases r on r.bot = o.bot left join bot_versions v on v.bot = r.bot and v.version = r.version
      where me.bot = $1 and d.app is null and r.version is not null and (v.handlers is null or 'message' = any(v.handlers)) order by d2.name`, [bot]);
    return rows.map(row => row.name);
  }

  /** check, of a draft's files. */
  async checkDraft(draft: Draft, bot = "") {
    const sources = codeOf(draft.files);
    const bundled = draft.problems.length ? { ok: false as const, problems: draft.problems } : await this.bundle(bot, draft.files);
    // Page refusals still block preview and release, but a JS bundle that built can report its type errors now too.
    const types = bundled.ok || ("built" in bundled && bundled.built) ? await this.types(sources) : [];
    const steps = bot && bundled.ok ? await this.stepsProblem(bot, bundled.manifest) : null;
    const problems = [...(bundled.ok ? [] : bundled.problems), ...(steps ? [{ file: ENTRY, message: steps }] : []), ...types];
    const voice = bundled.ok && this.deps.voiceLibrary ? await validateVoice(this.deps.voiceLibrary, bundled.manifest.voiceCharacter) : { problems: [], warnings: [] };
    problems.push(...voice.problems);
    if (bot) void recordPageRefusals(this.deps.db, bot, problems);
    const warnings = [...("warnings" in bundled ? bundled.warnings ?? [] : []), ...(bundled.ok ? modelWarnings(bundled.manifest, sources) : []), ...voice.warnings];
    return {
      ok: !problems.length, ...(bundled.ok ? { manifest: bundled.manifest, handlers: bundled.handlers, pages: bundled.pages } : {}), problems,
      ...(warnings.length ? { warnings } : {}), ...(draft.ignored.length ? { ignored: draft.ignored } : {}),
    };
  }

  /**
   * Run the saved code (the person's) or a draft of the builder's for a synthetic event against the bot's preview
   * database, recorded in its test channel's transcript (preview_runs) as it starts and once it ends. Discord actions
   * are recorded, not sent. A draft that does not build is the run's outcome (reason "build").
   */
  /**
   * Hear one of the voices (Settings → Voice): `text` (else a line with the bot's name) in `voice`, made by camelRun now
   * and streamed back as WAV, kept nowhere. VOICE_PREVIEW_LIMITS.perHour a user, counted when asked (failed ones too).
   */
  async voicePreview(user: string, bot: string, input: { voice: string; text?: string }, signal?: AbortSignal) {
    await this.worked(user, bot);
    if (!this.deps.voice) throw new ApiError(404, "voice_off", "Voice isn't on here");
    if (!botVoice(input.voice)) throw badRequest(`voice: one of ${VOICE_LIST}`);
    const text = (input.text ?? "").trim();
    if (text.length > VOICE_PREVIEW_LIMITS.textChars) throw badRequest(`text: ${VOICE_PREVIEW_LIMITS.textChars} characters at most`);
    const { db } = this.deps;
    // Each user's own: an advisory lock keeps two at once from both taking the last one.
    const wait = await transaction(db, async sql => {
      await sql.query("select pg_advisory_xact_lock(hashtext('voice-previews:' || $1))", [user]);
      await sql.query("delete from voice_previews where owner = $1 and at < now() - interval '1 hour'", [user]);
      const { rows: [row] } = await sql.query<{ count: number; wait: number | null }>(
        "select count(*)::int as count, ceil(extract(epoch from (min(at) + interval '1 hour' - now())))::int as wait from voice_previews where owner = $1", [user]);
      if (row.count >= VOICE_PREVIEW_LIMITS.perHour) return Math.max(1, row.wait ?? 60);
      await sql.query("insert into voice_previews (owner) values ($1)", [user]);
      return 0;
    });
    if (wait) throw tooMany("voice_preview_limit", `That's ${VOICE_PREVIEW_LIMITS.perHour} previews in the last hour. Try again in ${Math.ceil(wait / 60)} min.`, wait);
    const name = (await this.deps.admin.directory.bot(bot))?.name ?? "your bot";
    try {
      return await this.deps.voice.previewVoice({ bot, owner: user, voice: input.voice, text: text || previewLine(name), ...(signal ? { signal } : {}) });
    } catch (error) {
      if (error instanceof HostError) throw new ApiError(502, "voice_preview_failed", error.message);
      throw error;
    }
  }

  async preview(user: { id: string; name: string }, bot: string, input: PreviewInput, options: { draft?: Draft; actor?: PreviewActor; clientId?: string; alarm?: PreviewSchedule } = {}): Promise<PreviewRun & { requires?: string[] }> {
    // A shared bot's collaborator too, in its test server as they see it (their roles there: src/app/server-copy.ts).
    const { previewGeneration } = await this.worked(user.id, bot);
    // A banned bot doesn't run, in a test channel either (src/app/bans.ts).
    await assertBotNotBanned(this.deps.db, bot);
    const copied = await this.deps.copies?.read(user.id, bot).catch(() => null);
    const copy = copied?.copy ?? null;
    const standIns = new Map<string, StandIn>();
    const guild = copy?.guild ?? PREVIEW_GUILD;
    const actor = options.actor ?? "person";
    const { draft } = options;
    const id = () => String(((BigInt(Date.now()) - 1420070400000n) << 22n) + BigInt(Math.floor(Math.random() * 4096)));
    input = previewAsked(input);
    const pip = input.as === "pip";
    const person = input.as && input.as !== "pip" ? PREVIEW_PEOPLE[input.as] : undefined;
    if ((input.as && !pip && !person) || (input.channel && !PREVIEW_CHANNELS[input.channel])) throw badRequest("as: alex, sam or pip; channel: try or general");
    if (pip && input.kind !== "message") throw badRequest("as pip (a camel bot): a message only; bots' other events never reach bots");
    if (input.userInstall && input.kind !== "command" && input.kind !== "interaction") throw badRequest("userInstall: a command, or a click on its answer (kind interaction)");
    if (input.userInstall && !(await this.deps.admin.directory.bot(bot))?.app) throw badRequest(USER_INSTALL_SHARED);
    // A click or reaction on a message happens where the message is, as on Discord: a thread the bot sent it to, say.
    const on = (input.kind === "interaction" || input.kind === "reaction") && input.messageId && /^\d{17,20}$/.test(input.messageId)
      ? await previewMessageChannel(this.deps.db, bot, input.messageId) : null;
    const channel = on ? on.sent ?? PREVIEW_CHANNELS[on.home] : input.channel ? PREVIEW_CHANNELS[input.channel] : PREVIEW_CHANNEL;
    const who = pip ? { id: PREVIEW_BOT.id, name: PREVIEW_BOT.name } : person ?? { id: user.id, name: user.name };
    const everyoneBits = copy ? copyPermissions(copy, [], PREVIEW_PEOPLE.alex.id).reduce((bits, name) => bits | COMMAND_PERMISSION_BITS[name], 0n).toString() : "0";
    const base = { bot, guild, channel, user: { ...who, avatar: discordAvatar(who), ...(person === PREVIEW_PEOPLE.sam ? { serverTag: { ...PREVIEW_SERVER_TAG } } : {}) }, at: Date.now() };
    // Alex and Sam are members without any permission; the person is the test server's owner. A command that needs
    // one is refused them, as Discord does: the run's outcome (reason "refused"), the bot not run.
    const refuse = (spec: Parameters<typeof missingPermissions>[0], command: string) => {
      const missing = person ? missingPermissions(spec, { permissions: everyoneBits }) : [];
      if (missing.length) throw new ApiError(400, "refused", `Discord refuses /${command} for ${person!.name}: it needs ${missing.join(" and ")}, and ${person!.name} has ${copy ? `only what @everyone has in ${copy.server.name}` : "no permissions in the test server"}. Refused before the bot's code ran, as Discord refuses it live: the preview checked the command's permission, and it works; the bot didn't run. To run the handler, preview it without as (you are the server's owner)`);
    };
    // Who and where, as the run records it, when not the owner in the test channel.
    const where = { ...(person ? { as: person.name } : pip ? { as: PREVIEW_BOT.name } : {}), ...(channel === PREVIEW_CHANNELS.general ? { channel: "general" as const } : {}) };
    // The event as asked, with the ids it gets: checked before anything is recorded.
    let event: (bundled: { manifest: BotManifest }) => BotEvent;
    let pageCommandNames = new Set<string>();
    let taken: PreviewSchedule | null = null;
    let preparedBundle: Awaited<ReturnType<Bots["bundle"]>> | undefined;
    let request: PreviewRunRequest;
    /** What camel made of a speech event (addressed or not, and why): the first line of its logs, as the bot's turn decision. */
    let decision: string | undefined;
    // A command's `requires`, as Discord names them: what Alex and Sam (no permissions) lack, and the run says (#227).
    let restricted: string[] = [];
    if (input.kind === "message") {
      const typed = input.content ?? "";
      const messageId = id();
      const replyTo = input.replyTo && /^\d{17,20}$/.test(input.replyTo) ? input.replyTo : undefined;
      // A reply addresses the bot when it is to one of the bot's messages (as Discord tells by its author).
      const toBot = !!replyTo && !!(await this.deps.db.query("select 1 from preview_runs where bot = $1 and actions @> $2::jsonb limit 1", [bot, JSON.stringify([{ id: replyTo }])])).rowCount;
      const heard = await this.heard(bot, typed, toBot);
      const files = await this.attachments(bot, previewGeneration, input.attachments);
      if (!typed.trim() && !files.length) throw badRequest("A message needs some text or a file: content (its text), or attachments");
      // What the bot gets: without Message Content (its own app's), Discord blanks what doesn't mention it.
      const content = heard.blank ? "" : typed;
      const attachments = heard.blank ? [] : files.map(file => ({ id: file.id, name: file.name, url: file.url, contentType: file.contentType, size: file.size, ...(file.voice ? { voice: file.voice } : {}) }));
      const shown = files.map(file => ({ id: file.id, name: file.name, url: file.url, contentType: file.contentType, size: file.size, ...(file.voice ? { voice: file.voice } : {}) }));
      // Pip's message: another camel bot's, as live (src/discord/hear-bots.ts).
      const fromBot = pip ? { camelBot: PREVIEW_BOT.camelBot, depth: input.depth ?? 1 } : undefined;
      if (fromBot && !(Number.isInteger(fromBot.depth) && fromBot.depth >= 1 && fromBot.depth <= 10)) throw badRequest("depth: a whole number from 1 to 10");
      request = {
        kind: "message", content: typed, messageId, mentionsBot: heard.mentionsBot, ...(shown.length ? { attachments: shown } : {}),
        ...(replyTo ? { replyTo } : {}), ...(heard.blank ? { blank: true } : {}), ...(fromBot ? { depth: fromBot.depth } : {}), ...where,
      };
      event = bundled => {
        // As live, a bot that takes only messages addressed to it gets no other (src/discord/messages.ts).
        if (!heard.mentionsBot && addressedOnly(bundled.manifest)) {
          throw new ApiError(400, "not_delivered", "Live, this message wouldn't reach the bot: its manifest has messageEvents \"addressed\", and the message " +
            "doesn't address it (its name or prefix first, an @mention, or a reply to it). The bot didn't run (not an error)");
        }
        if (fromBot) this.deliversBotMessage(bot, channel, bundled.manifest, fromBot.depth);
        return { ...base, kind: "message", message: { id: messageId, content, mentionsBot: heard.mentionsBot, ...(replyTo ? { replyTo } : {}), ...(attachments.length ? { attachments } : {}), ...(fromBot ? { fromBot } : {}) } };
      };
    } else if (input.kind === "command") {
      if (!input.command) throw badRequest("command: the command's name, as its manifest names it (no /). A button or select is kind interaction, with its customId");
      const made = { ...await this.made(bot, previewGeneration, copy ?? undefined), standIns };
      const { command, options: values = {} } = input;
      // Its files fill its attachment options, in order, as Discord's file pickers would.
      const files = (await this.attachments(bot, previewGeneration, input.attachments)).map(file => ({ id: file.id, name: file.name, url: file.url, contentType: file.contentType, size: file.size }));
      request = { kind: "command", command, options: values, ...(files.length ? { attachments: files } : {}), ...where };
      // An ephemeral command's replies are private, as the live edge defers it.
      event = bundled => {
        const spec = previewCommand(bundled.manifest, command);
        // Page commands have no options, as in the live edge's event, even when the preview supplies stale values.
        const values: NonNullable<PreviewInput["options"]> = spec && !spec.group && pageCommandNames.has(spec.name) ? {} : input.options ?? {};
        // As live: whoever may not use it is refused before its form opens.
        if (spec) refuse(spec, command);
        restricted = spec ? missingPermissions(spec, { permissions: everyoneBits }) : [];
        if (spec?.modal) throw badRequest(`/${command} opens a form: submit it (kind interaction, customId "${command}", fields)`);
        const pickers = (spec?.options ?? []).filter(option => option.type === "attachment");
        const typed = pickers.find(option => option.name in values);
        if (typed) throw badRequest(`${typed.name} is a file: attach one (attachments) instead of giving a value`);
        if (files.length > pickers.length) throw badRequest(`/${command} takes ${pickers.length} file${pickers.length === 1 ? "" : "s"} (its attachment options), not ${files.length}`);
        // #513: Discord sends a command only with its required options, so its handler never gets one undefined.
        const missing = (spec?.options ?? []).filter(option => option.required && (option.type === "attachment" ? pickers.indexOf(option) >= files.length : values[option.name] === undefined || values[option.name] === ""));
        if (missing.length) {
          throw badRequest(`/${command} needs ${missing.map(option => option.type === "attachment" ? `${option.name} (a file: attachments, in the order of its attachment options)` : `${option.name} (options.${option.name})`).join(", ")}: Discord doesn't send it without them`);
        }
        // Discord's picker offers only the files an option's fileTypes allow.
        const misfit = files.findIndex((file, index) => !fileTypeFits(pickers[index]!.fileTypes, file));
        if (misfit >= 0) throw badRequest(`${pickers[misfit]!.name} takes ${pickers[misfit]!.fileTypes!.join(", ")} files, not ${files[misfit]!.name}`);
        const named = previewMentions(spec, values, base.user, made);
        const options = { ...named.options, ...Object.fromEntries(files.map((file, index) => [pickers[index]!.name, file])) } as CommandEvent["options"];
        return {
          ...base, kind: "command", name: spec?.name ?? command, ...(spec?.group ? { group: spec.group } : {}), options, ...(named.resolved ? { resolved: named.resolved } : {}),
          interaction: { id: id(), token: "preview", ...(spec?.ephemeral ? { ephemeral: true } : {}) },
        };
      };
    } else if (input.kind === "webhook") {
      const name = input.webhook;
      try { webhookName(name); } catch { throw badRequest("webhook: a name starting with a lowercase letter, up to 64 letters, digits, - or _"); }
      const fake = await webhookEvent(bot, name!, new Request("https://preview.invalid/", {
        method: "POST", headers: input.headers ?? { "content-type": "application/json" }, body: input.content ?? "{}",
      }));
      request = { kind: "webhook", webhook: name };
      event = () => fake;
    } else if (input.kind === "feed") {
      if (!input.feed) throw badRequest("feed: provide a public HTTPS feed URL to preview its latest item");
      const items = await this.deps.dispatcher.feeds.read(bot, input.feed, true).catch(error => {
        if (error instanceof HostError) throw badRequest(`Feed preview: ${error.message}`);
        throw error;
      });
      const item = items[0];
      if (!item) throw badRequest("The feed has no items to preview");
      request = { kind: "feed", feed: input.feed };
      event = bundled => ({ kind: "feed", bot, at: Date.now(), guild: null, channel: null, user: null,
        feed: bundled.manifest.feeds?.find(f => f.url === input.feed) ?? { url: input.feed! }, item });
    } else if (input.kind === "schedule") {
      const name = input.schedule;
      if (!name) throw badRequest("schedule: which schedule or alarm to fire");
      // One the bot set (an alarm goes, a schedule moves on), else one of its code's manifest.
      preparedBundle = draft?.problems.length ? { ok: false, problems: draft.problems } : await this.bundle(bot, draft?.files);
      taken = options.alarm ?? (preparedBundle.ok
        ? await this.schedules.take(bot, previewGeneration, name, preparedBundle.manifest.storage === "server" ? guild : null)
        : null);
      const now = Date.now();
      const set = taken;
      // None of that name: what the bot has set, and whether it went off already, so the next try can be the right one.
      const unknown = set ? null : await this.unknownSchedule(bot, previewGeneration, name);
      request = { kind: "schedule", schedule: name, ...(set?.kind === "at" ? { once: true } : {}), ...(options.alarm ? { auto: true } : {}) };
      event = bundled => {
        const manifestEntry = bundled.manifest.schedules?.find(entry => entry.name === name);
        if (!set && !manifestEntry) throw badRequest(unknown!(bundled.manifest.schedules?.map(entry => entry.name) ?? []));
        return {
          kind: "schedule", bot, name, guild: set?.guild ?? (manifestEntry?.scope === "guild" ? guild : null), channel: null, user: null, at: now,
          scheduledAt: set?.kind === "at" ? set.nextAt : now, firedAt: now,
          ...(set?.kind === "at" ? { once: true as const } : {}), ...(set?.data !== undefined && set?.data !== null ? { data: set.data } : {}),
        };
      };
    } else if (input.kind === "reaction") {
      const emoji = input.emoji?.trim() ?? "";
      try { parseEmoji(emoji); } catch { throw badRequest("emoji: a Unicode emoji, or a custom one as <:name:id>"); }
      const action = input.action === "remove" ? "remove" : "add";
      if (input.action && input.action !== "add" && input.action !== "remove") throw badRequest("action: add or remove");
      // The message reacted to: one the preview showed (a bot's message), else one that reads like one.
      const messageId = input.messageId && /^\d{17,20}$/.test(input.messageId) ? input.messageId : id();
      request = { kind: "reaction", emoji, action, messageId, ...where };
      event = bundled => {
        if (!bundled.manifest.reactions) throw badRequest("The bot hears no reactions: its manifest needs `reactions: true` (and a reaction handler)");
        return { ...base, kind: "reaction", action, emoji, message: { id: messageId } };
      };
    } else if (input.kind === "member") {
      const action = input.action === "leave" ? "leave" : "join";
      if (input.action && input.action !== "join" && input.action !== "leave") throw badRequest("action: join or leave");
      request = { kind: "member", action, ...(person ? { as: person.name } : {}) };
      event = bundled => {
        if (!bundled.manifest.members) throw badRequest("The bot hears no members: its manifest needs `members: true` (and a member handler)");
        const now = Date.now();
        return { kind: "member", bot, action, guild, channel: null, user: base.user, at: now, member: { bot: false, ...(action === "join" ? { joinedAt: now } : {}) } };
      };
    } else if (input.kind === "voice") {
      const action = input.action ?? "join";
      if (action !== "join" && action !== "leave" && action !== "move") throw badRequest("action: join, leave or move");
      request = { kind: "voice", action, ...(person ? { as: person.name } : {}) };
      event = bundled => {
        if (!bundled.manifest.voice) throw badRequest("The bot hears no voice channels: its manifest needs `voice: true` (and a voice handler)");
        const { lounge, games } = PREVIEW_VOICE;
        const where = action === "join" ? { channel: lounge } : action === "leave" ? { channel: null, from: lounge } : { channel: games, from: lounge };
        return { kind: "voice", bot, action, guild, ...where, user: base.user, at: Date.now(), member: { bot: false } };
      };
    } else if (input.kind === "speech") {
      // What someone said in voice channel Lounge, typed: a test channel joins no voice, so nothing is really heard.
      const text = input.content?.trim() ?? "";
      if (!text) throw badRequest("content: what they said in the voice channel");
      request = { kind: "speech", content: text, ...(person ? { as: person.name } : {}) };
      const name = (await this.deps.admin.directory.bot(bot))?.name ?? bot;
      event = bundled => {
        if (!bundled.manifest.listen) throw badRequest("The bot isn't in voice channels: its manifest needs `listen: true` (and a speech handler, for what people say there)");
        // About two and a half words a second, as people speak.
        const seconds = Math.max(1, Math.round(text.split(/\s+/).length / 2.5 * 10) / 10);
        // Addressed as live, roughly: its name or a wake word (live, someone talking with it is too).
        const named = namedBy(text, name, bundled.manifest.wakeWords ?? []);
        const addressed = !!named;
        decision = named ? `heard as addressed: it says “${named}”` : "heard as not addressed: it says neither the bot's name nor a wake word";
        const now = Date.now();
        return { kind: "speech", bot, guild, channel: PREVIEW_VOICE.lounge, user: base.user, at: now, startedAt: now - seconds * 1000, text, seconds, language: "en", addressed };
      };
    } else if (input.kind === "authorized") {
      // Someone (the person, or `as`) allowed the bot's own app on Discord's screen from its authorize link; `content`: the
      // link's data.
      const data = input.content?.trim() || undefined;
      request = { kind: "authorized", ...(data ? { content: data } : {}), ...(person ? { as: person.name } : {}) };
      event = bundled => {
        if (!bundled.manifest.joinServers) throw badRequest("The bot adds nobody to servers: its manifest needs `joinServers: true` (and an authorized handler)");
        return { kind: "authorized", bot, guild: null, channel: null, user: base.user, at: Date.now(), scopes: ["identify", "guilds.join"], ...(data ? { data } : {}) };
      };
    } else if (input.kind === "twitch") {
      // A Twitch channel the bot hears went live (or offline): `content` its login, else the manifest's first channel.
      // Made up, as Twitch would send it: a preview needs no Twitch.
      if (input.action && input.action !== "online" && input.action !== "offline") throw badRequest("action: online (the default: the channel went live) or offline");
      const action = input.action === "offline" ? "offline" : "online";
      const given = input.content?.trim();
      let login: string | undefined;
      try { login = given ? twitchLogin(given) : undefined; } catch (error) { throw badRequest(`content: ${(error as Error).message}`); }
      request = { kind: "twitch", action, ...(login ? { content: login } : {}) };
      event = bundled => {
        const twitch = manifestTwitch(bundled.manifest);
        if (!twitch) throw badRequest("The bot hears no Twitch channels: its manifest needs `twitch` (and a twitch handler)");
        const channel = login ?? twitch.channels[0] ?? "camelai";
        if (!twitch.events.includes(action)) throw badRequest(`The bot hears its Twitch channels go ${twitch.events.join(" and ")}, not ${action}: its manifest's twitch.events`);
        return previewTwitchEvent(bot, channel, action);
      };
    } else if (input.kind === "presence") {
      // Someone (the person, or `as`) set their custom status to `content`, came online (no content), or went offline
      // (action leave), as their next presence change would say it.
      const action = input.action === "leave" ? "leave" : "join";
      if (input.action && input.action !== "join" && input.action !== "leave") throw badRequest("action: join (came online, or changed status) or leave (went offline)");
      const status = input.content?.trim().slice(0, 128) || null;
      request = { kind: "presence", action, ...(status ? { content: status } : {}), ...(person ? { as: person.name } : {}) };
      event = bundled => {
        if (!bundled.manifest.presence) throw badRequest("The bot reads no presences: its manifest needs `presence: true` (and a presence handler)");
        const custom = (text: string | null) => ({ status: "online" as const, customStatus: text, activities: text ? [{ type: "custom" as const, name: "Custom Status", state: text }] : [] });
        const offline = { status: "offline" as const, customStatus: null, activities: [] };
        const [before, after] = action === "leave" ? [custom(status), offline] : status ? [custom(null), custom(status)] : [offline, custom(null)];
        return { kind: "presence", bot, guild, channel: null, user: { id: base.user.id, name: "" }, at: Date.now(), presence: after, before };
      };
    } else if (input.kind === "erlc") {
      // A new entry in the bot's ER:LC server's logs: the person (or `as`) ran `content` there (a command, ":h hi"), or
      // joined (the default) or left it (action leave), as the log feed would deliver it.
      const command = input.content?.trim().startsWith(":") ? input.content.trim().slice(0, 500) : null;
      const action = input.action === "leave" ? "leave" : "join";
      if (input.action && input.action !== "join" && input.action !== "leave") throw badRequest("action: join (the default) or leave the ER:LC server");
      request = { kind: "erlc", ...(command ? { content: command } : { action }), ...(person ? { as: person.name } : {}) };
      event = bundled => {
        if (!bundled.manifest.erlc) throw badRequest("The bot hears no ER:LC server: its manifest needs `erlc: {}` (and an erlc handler)");
        const player = { name: (person?.name ?? "you").replace(/[^A-Za-z0-9_]/g, "") || "Player", id: 1 };
        const at = Date.now();
        return { kind: "erlc", bot, guild: null, channel: null, user: null, at, server: { id: "PreviewServer", name: "Test server" },
          entries: [command ? { type: "command", at, player, command } : { type: action, at, player }] };
      };
    } else if (input.kind === "boost") {
      const messageId = id();
      request = { kind: "boost", messageId, ...where };
      event = bundled => {
        if (!bundled.manifest.boosts) throw badRequest("The bot hears no boosts: its manifest needs `boosts: true` (and a boost handler)");
        return { ...base, kind: "boost", boost: { count: 1 }, message: { id: messageId } };
      };
    } else if (input.kind === "audit") {
      const action = (input.auditAction ?? "channelDelete") as AuditAction;
      const type = AUDIT_ACTIONS[action as keyof typeof AUDIT_ACTIONS];
      if (type === undefined) throw badRequest(`auditAction: one of ${Object.keys(AUDIT_ACTIONS).join(", ")}`);
      request = { kind: "audit", auditAction: action, ...(person ? { as: person.name } : {}) };
      event = bundled => {
        if (!bundled.manifest.audit) throw badRequest("The bot hears no audit log: its manifest needs `audit: true` (and an audit handler)");
        const entryId = id();
        // What it was done to: a channel's (the test channel's other one), a role's, or a member's (Alex, unless Alex did it).
        const target = /^(channel|permission|thread|message)/.test(action) ? PREVIEW_CHANNELS.general : /^role/.test(action) ? PREVIEW_ROLES[1]!.id
          : person?.id === PREVIEW_PEOPLE.alex.id ? PREVIEW_PEOPLE.sam.id : PREVIEW_PEOPLE.alex.id;
        const entry = { id: entryId, action, type, user: base.user.id, target, reason: null, at: Date.now() };
        return { kind: "audit", bot, guild, channel: null, user: { id: base.user.id, name: "" }, at: entry.at, entry };
      };
    } else if (input.kind === "messageEdited" || input.kind === "messageDeleted") {
      // A message someone edited (to `content`) or deleted: one the preview showed, else one that reads like one.
      const kind = input.kind;
      const messageId = input.messageId && /^\d{17,20}$/.test(input.messageId) ? input.messageId : id();
      const content = input.content ?? "";
      if (kind === "messageEdited" && !content.trim()) throw badRequest("content: the message's new text");
      request = { kind, messageId, ...(kind === "messageEdited" ? { content } : {}), ...where };
      event = bundled => {
        if (!bundled.manifest.edits) throw badRequest("The bot hears no edits or deletes: its manifest needs `edits: true` (and a messageEdited or messageDeleted handler)");
        const now = Date.now();
        return kind === "messageEdited"
          ? { ...base, kind, message: { id: messageId, content, editedAt: now } }
          : { kind, bot, guild, channel, user: null, at: now, messages: [messageId] };
      };
    } else if (input.kind === "tool") {
      if (!input.tool) throw badRequest("tool: which of the bot's tools to call");
      const { tool, args = {}, call } = input;
      request = { kind: "tool", tool, args, ...(call ? { agent: call.agent.name, key: call.agent.key } : {}) };
      // As one of its agents would call it: the agent that did, or the manifest's first agent, for a preview key.
      event = bundled => ({ ...base, kind: "tool", name: tool, args, call: call ?? { id: `preview-${id()}`, agent: { name: Object.keys(bundled.manifest.agents ?? {})[0] ?? "preview", key: "preview" }, turn: null } });
    } else {
      if (!input.customId) throw badRequest("customId: the button's or select's customId (a preview's actions list them); a command's form: customId the command's name, with its fields. A slash command itself is kind command");
      const permissions = copy ? copyPermissions(copy, person ? [] : copy.ownerRoles ?? [], who.id) : [...(person ? PREVIEW_EVERYONE : COMMAND_PERMISSIONS)];
      const { customId, values, fields, selected, checked, modal } = input;
      // The message the component is on, when it is one the preview showed (else one that reads like one).
      const messageId = input.messageId && /^\d{17,20}$/.test(input.messageId) ? input.messageId : id();
      const made = { ...await this.made(bot, previewGeneration, copy ?? undefined), standIns };
      if (fields || selected || checked || modal) {
        // A form, submitted: a command's (customId its name; no message, private when the command is), or one a
        // button opened (`modal` its name; customId the button's), as the live edge makes its event.
        const files = await this.attachments(bot, previewGeneration, input.attachments);
        const uploads = files.map(file => ({ id: file.id, name: file.name, url: file.url, contentType: file.contentType, size: file.size }));
        request = {
          kind: "interaction", customId, ...(modal ? { modal, messageId } : {}), ...(modal && values?.length ? { values } : {}), fields: fields ?? {}, ...(selected ? { selected } : {}), ...(checked ? { checked } : {}),
          ...(uploads.length ? { attachments: uploads } : {}), ...where,
        };
        event = bundled => {
          const spec = modal ? undefined : previewCommand(bundled.manifest, customId);
          const form = modal ? bundled.manifest.modals?.[modal] : spec && commandModal(bundled.manifest, spec.modal);
          if (!form) throw badRequest(modal ? `The manifest has no modal "${modal}"` : noForm(bundled.manifest, customId));
          // A command's form is checked again on submit, as live: whoever may not use the command is refused.
          if (spec) refuse(spec, customId);
          const given = previewForm(form, { fields, selected, checked }, uploads, base.user, made);
          return {
            // A select's form carries what was chosen, as live; a command's, the command's name and group.
            ...base, kind: "interaction", customId: spec && !spec.group && pageCommandNames.has(spec.name) ? `/${spec.name}` : spec?.name ?? customId, permissions, ...(spec?.group ? { group: spec.group } : {}), ...(modal ? { modal } : typeof spec?.modal === "string" ? { modal: spec.modal } : {}), ...(modal && values?.length ? { values } : {}), ...given, ...(modal ? { message: { id: messageId } } : {}),
            interaction: { id: id(), token: "preview", ...(spec?.ephemeral ? { ephemeral: true } : {}) },
          };
        };
      } else {
        // The component, from the message the preview showed it on: a member, role or channel select's values name the
        // test server's; a click on a Chat in DMs button (dm: true) is marked dmOpened, as live once the DM is open.
        const component = input.messageId ? await this.component(bot, input.messageId, customId) : undefined;
        // #477: a button or select with a form opens it, as live: the bot's code runs only on its submit, never on the click.
        if (component?.modal) {
          throw badRequest(`${customId} opens form ${JSON.stringify(component.modal)}: a click runs no code, as live. Submit the form: kind interaction, modal "${component.modal}", customId "${customId}", messageId "${messageId}", with its values (fields, selected, checked)${component.type === "button" ? "" : " and values (what was chosen)"}`);
        }
        const picker = values?.length ? component?.type : undefined;
        const picks = values && picker ? previewPicks(picker, values, base.user, made, component?.channelTypes) : undefined;
        const dmOpened = component?.type === "button" && component.dm === true;
        request = { kind: "interaction", customId, ...(values ? { values } : {}), messageId, ...where };
        event = bundled => {
          // A command's name with no values: its form, submitted empty (previewForm says what it needs, if anything).
          const spec = input.messageId ? undefined : previewCommand(bundled.manifest, customId);
          const form = spec && commandModal(bundled.manifest, spec.modal);
          if (form) {
            refuse(spec!, customId);
            const given = previewForm(form, {}, [], base.user, made);
            return { ...base, kind: "interaction", customId: !spec!.group && pageCommandNames.has(spec!.name) ? `/${spec!.name}` : spec!.name, permissions, ...(spec!.group ? { group: spec!.group } : {}), ...(typeof spec!.modal === "string" ? { modal: spec!.modal } : {}), ...given, interaction: { id: id(), token: "preview", ...(spec!.ephemeral ? { ephemeral: true } : {}) } };
          }
          return {
            ...base, kind: "interaction", customId, permissions, ...(values ? { values: picks?.values ?? values } : {}), ...(picks?.resolved ? { resolved: picks.resolved } : {}),
            interaction: { id: id(), token: "preview" }, message: { id: messageId }, ...(dmOpened ? { dmOpened: true as const } : {}),
          };
        };
      }
    }
    // Through someone's own install, as live (interactions.ts routeApp): only a userInstall command (or a click on its
    // answer) runs, with `context: "user"`, and the host lets it only answer (preview.ts).
    if (input.userInstall) {
      const asked = event;
      request = { ...request, userInstall: true };
      event = bundled => {
        const made = asked(bundled);
        if (made.kind === "command" && previewCommand(bundled.manifest, input.command!)?.userInstall !== true) {
          throw badRequest(`/${input.command} has no userInstall: live, from someone's own install ("Add to my apps") it isn't offered, and camel answers "not available". The bot didn't run`);
        }
        return { ...made, context: "user" } as BotEvent;
      };
    }
    const runs = this.runs;
    const seq = await runs.start({ bot, owner: user.id, actor, code: draft ? "draft" : "saved", request, ...(options.clientId ? { clientId: options.clientId } : {}) });
    try {
      const bundled = preparedBundle ?? (draft?.problems.length ? { ok: false as const, problems: draft.problems } : await this.bundle(bot, draft?.files));
      if (!bundled.ok) {
        return await runs.finish(bot, seq, { ok: false, reason: "build", error: `The ${draft ? "draft" : "saved code"} does not build: ${bundled.problems.map(problem => problem.message).join("; ")}`, wallMs: 0, logs: [] }, []);
      }
      const pageSet = base.guild ? await new PreviewServerCommands(this.deps.db).read(bot, previewGeneration, base.guild) : { commands: [], forms: {} };
      pageCommandNames = new Set(mergeServerCommands(bundled.manifest, pageSet.commands).commands.map(command => command.name));
      const payload = event({ ...bundled, manifest: previewServerManifest(bundled.manifest, pageSet) });
      const extra = standIns.size ? withStandIns(copy, standIns.values()) : undefined;
      const server = copied?.copy && extra ? { ...copied, copy: { ...copied.copy, channels: extra.channels, roles: extra.roles } } : copied;
      const result = await this.deps.dispatcher.preview({
        bot, owner: user.id, store: previewStore(bot, previewGeneration), script: bundled.script, sourceMap: bundled.sourceMap, manifest: bundled.manifest, event: payload,
        ...(server ? { copied: server } : {}),
        ...(!copy && extra ? { standIns: extra } : {}),
        preview: { generation: previewGeneration, code: draft ? "draft" : "saved", actor },
      });
      if (standIns.size) {
        const used = [...standIns.values()].map(t => `${t.type} ${JSON.stringify(t.name)} (${t.id})`);
        result.outcome.logs.unshift({ level: "info", at: Date.now(), message: `camel: This preview used stand-ins for ${used.join(", ")}. Use read_test_server for real IDs.` });
      }
      if (decision) result.outcome.logs.unshift({ level: "info", message: `camel: ${decision}`, at: Date.now() });
      const run = await runs.finish(bot, seq, result.outcome, result.actions, result.costUsd);
      return restricted.length ? { ...run, requires: restricted } : run;
    } catch (error) {
      // Discord refusing someone a command is what the run shows, not an error of the request's.
      // So is a message live routing wouldn't deliver (a bot's: no hearBots, the chain's depth, the breaker; or one not
      // addressed to a bot that takes only those).
      if (error instanceof ApiError && (error.code === "refused" || error.code === "not_delivered")) {
        return await runs.finish(bot, seq, { ok: false, reason: error.code, error: error.message, wallMs: 0, logs: decision ? [{ level: "info", message: `camel: ${decision}`, at: Date.now() }] : [] }, []);
      }
      // What was asked can't run (no such schedule): say so; anything else, that it couldn't run.
      const asked = error instanceof ApiError && error.status < 500;
      await runs.finish(bot, seq, { ok: false, reason: asked ? "request" : "service", error: asked ? error.message : "The preview couldn't run: try again", wallMs: 0, logs: [] }, [])
        .catch(() => undefined);
      throw error;
    }
  }

  /**
   * Whether Pip's message would reach the bot live (src/discord/hear-bots.ts): its manifest's `hearBots`, the chain's
   * depth, and the breaker, counted per bot and channel on this node as live. Throws `not_delivered` when not.
   */
  private deliversBotMessage(bot: string, channel: string, manifest: BotManifest, depth: number): void {
    const notDelivered = (why: string) => new ApiError(400, "not_delivered", `Live, Pip's message wouldn't reach the bot: ${why}. The bot didn't run (not an error)`);
    if (!manifest.hearBots) throw notDelivered("bots' and webhooks' messages reach only a bot whose manifest has hearBots (true, or \"camel\" for camel bots only)");
    const { depth: max, pairPerMinute, cooldownMs } = this.botChat.limits;
    if (depth >= max) throw notDelivered(`it is ${depth} messages down a chain of bots answering bots, and bots hear at most ${max - 1} (camel's limit against loops; live, the bot's logs say so once)`);
    const admitted = this.botChat.admit(`${bot}:${channel}`, { camelBot: PREVIEW_BOT.camelBot, webhook: false, depth, key: `bot:${PREVIEW_BOT.camelBot}` }, [bot]);
    if (!admitted.length) {
      throw notDelivered(`more than ${pairPerMinute} of Pip's messages reached it in a minute, so camel paused them for ${Math.round(cooldownMs / 60_000)} min (its limit against bots looping each other; live, the bot's logs say so once). People's messages still arrive`);
    }
  }

  /** The roles and channels (not threads) the bot made in earlier previews of this test data, by name: picks name them. */
  private async made(bot: string, generation: number, copy?: ServerCopy): Promise<Made> {
    const state = await this.server.read(bot, generation);
    return {
      roles: state.roles.map(role => ({ id: role.id, name: role.name })),
      channels: state.channels.filter(channel => channel.channel).map(channel => ({
        id: channel.id, name: channel.label.replace(/^#/, ""), ...(channel.type ? { type: channel.type } : {}),
      })),
      ...(copy ? { copy } : {}),
    };
  }

  /**
   * Why there is no schedule or alarm `name` to fire in a preview, given its manifest's: the ones the bot has set in its
   * test data, and when one of that name went off last (an alarm fires once, by itself when due within 15 minutes).
   */
  private async unknownSchedule(bot: string, generation: number, name: string): Promise<(manifest: string[]) => string> {
    const [pending, { rows: [fired] }] = await Promise.all([
      this.schedules.list(bot, generation),
      this.deps.db.query(
        "select seq, (request->>'auto')::boolean as auto from preview_runs where bot = $1 and request->>'kind' = 'schedule' and request->>'schedule' = $2 order by seq desc limit 1",
        [bot, name]),
    ]);
    const names = (list: string[]) => list.length ? list.slice(0, 10).map(entry => `"${entry}"`).join(", ") + (list.length > 10 ? `, and ${list.length - 10} more` : "") : "none";
    return manifest => [
      `No schedule or alarm named "${name}" is set in the preview.`,
      fired ? `One of that name went off already (run ${fired.seq}${fired.auto ? ", by itself when due" : ", by hand"}): an alarm fires once, so preview what sets it again first.` : "",
      `Set now: ${names(pending.map(entry => entry.name))}; in the manifest: ${names(manifest)}.`,
      fired ? "" : "An alarm the code sets (ctx.schedule.at) exists only once a preview ran the code that sets it, under the name it gives.",
    ].filter(Boolean).join(" ");
  }

  /**
   * A preview's agent turn, ended (src/app/turns.ts): delivered to the `agent` handler of the code that started it
   * (the saved code, or the builder's draft as it is now) on its test data, and its run finished with what streamed,
   * what the handler did, and what both cost. A turn whose test data was reset since is not delivered.
   */
  async previewAgentEvent(event: AgentEvent, preview: PreviewTurn, costUsd: number): Promise<Dispatched> {
    const { bot } = event;
    const { rows } = await this.deps.db.query(`select b.preview_generation from app_bots b where b.bot = $1 and ${workedBy("b", "$2")}`, [bot, preview.owner]);
    const streamed = (await this.runs.get(bot, preview.run))?.actions ?? [];
    const end = (outcome: EventOutcome, actions: PreviewAction[] = [], cost = 0) => this.runs.finish(bot, preview.run, outcome, [...streamed, ...actions], costUsd + cost);
    const failed = async (reason: string, error: string): Promise<Dispatched> => {
      const outcome = { ok: false, reason, error, wallMs: 0, logs: [] };
      if (rows[0]) await end(outcome);
      return { ran: true, node: "preview", outcome };
    };
    if (!rows[0]) return { ran: false, reason: "The bot is gone" };
    if (rows[0].preview_generation !== preview.generation) return failed("reset", "The test data was reset while the agent answered: its agent handler did not run");
    const draft = preview.code === "draft" ? await this.deps.drafts.read(bot) : undefined;
    const bundled = draft?.problems.length ? { ok: false as const, problems: draft.problems } : await this.bundle(bot, draft?.files);
    if (!bundled.ok) return failed("build", `The ${draft ? "draft" : "saved code"} does not build: ${bundled.problems.map(problem => problem.message).join("; ")}`);
    let result;
    try {
      result = await this.deps.dispatcher.preview({
        bot, owner: preview.owner, store: previewStore(bot, preview.generation), script: bundled.script, sourceMap: bundled.sourceMap, manifest: bundled.manifest, event,
        preview: { generation: preview.generation, code: preview.code, actor: preview.actor },
      });
    } catch (error) {
      return { ran: false, reason: (error as Error).message, retry: true };
    }
    await end(result.outcome, result.actions, result.costUsd);
    return { ran: true, node: "preview", outcome: result.outcome };
  }

  /**
   * A tool call by one of a preview's agents (src/api/agent-tools.ts): run on the code that started its turn, on its
   * test data, as a run of the test channel (so it shows there). Refused once the test data was reset since.
   */
  async previewTool(input: { bot: string; preview: Omit<PreviewTurn, "run">; name: string; args: Record<string, unknown>; call: ToolEvent["call"] }): Promise<PreviewRun> {
    const { bot, preview } = input;
    const { rows } = await this.deps.db.query(`select b.preview_generation, u.id, u.name from app_bots b join users u on u.id = $2 where b.bot = $1 and ${workedBy("b", "$2")}`, [bot, preview.owner]);
    if (!rows[0]) throw notFound("No such bot");
    if (rows[0].preview_generation !== preview.generation) throw new ApiError(409, "preview_reset", "The test data was reset since this agent started");
    const draft = preview.code === "draft" ? await this.deps.drafts.read(bot) : undefined;
    return this.preview({ id: rows[0].id, name: rows[0].name }, bot, { kind: "tool", tool: input.name, args: input.args, call: input.call }, { ...(draft ? { draft } : {}), actor: preview.actor });
  }

  /**
   * A builder's preview with what it left out filled in where exactly one value makes sense (previewDefaults): from the
   * code it runs (the draft, else the saved code), the schedules set in its test data, and the latest preview's actions.
   */
  async previewFill(user: string, bot: string, input: PreviewAsked, draft?: Draft): Promise<{ input: PreviewInput; defaulted: string[] }> {
    return previewDefaults(input, async () => {
      const { previewGeneration } = await this.worked(user, bot);
      const bundled = draft?.problems.length ? null : await this.bundle(bot, draft?.files);
      if (!bundled?.ok) return undefined;
      const copied = await this.deps.copies?.read(user, bot).catch(() => null);
      const pageSet = await new PreviewServerCommands(this.deps.db).read(bot, previewGeneration, copied?.copy?.guild ?? PREVIEW_GUILD);
      const manifest = previewServerManifest(bundled.manifest, pageSet);
      const [set, { rows }] = await Promise.all([
        this.schedules.list(bot, previewGeneration),
        this.deps.db.query<{ actions: PreviewAction[] }>("select actions from preview_runs where bot = $1 and kind = 'run' and actions is not null order by seq desc limit 20", [bot]),
      ]);
      const components = rows.map(row => previewComponents(row.actions)).find(found => found.length) ?? [];
      return {
        commands: (manifest.commands ?? []).map(entry => commandPath(entry)),
        forms: (manifest.commands ?? []).filter(entry => entry.modal).map(entry => commandPath(entry)),
        schedules: [...new Set([...set.map(entry => entry.name), ...(manifest.schedules ?? []).map(entry => entry.name)])],
        components,
      };
    });
  }

  /** The test data's schedules and alarms, soonest first (the manifest's are the code's: check lists them). */
  async previewSchedules(user: string, bot: string): Promise<PreviewSchedule[]> {
    const { previewGeneration } = await this.worked(user, bot);
    return this.schedules.list(bot, previewGeneration);
  }

  /**
   * An alarm a preview set to go off soon, now due (taken already): it fires in the test channel with the code that
   * set it (the saved code, or the builder's draft as it is now), as who set it.
   */
  async firePreviewAlarm(alarm: PreviewSchedule & { bot: string; owner: string }): Promise<void> {
    const { rows } = await this.deps.db.query("select id, name from users where id = $1", [alarm.owner]);
    if (!rows[0]) return;
    const draft = alarm.code === "draft" ? await this.deps.drafts.read(alarm.bot) : undefined;
    await this.preview({ id: rows[0].id, name: rows[0].name }, alarm.bot, { kind: "schedule", schedule: alarm.name }, { ...(draft ? { draft } : {}), actor: alarm.actor, alarm });
  }

  /**
   * The bot's test data: its tables (columns, how many rows) without `sql`; with it, what a read-only statement
   * (SELECT or WITH) finds, run on its owner in an event that is rolled back, so nothing it does is kept.
   * `where` (camel-builder's preview_data) picks a database of a bot with per-server storage: one server's
   * (`server`), or explicitly the shared one. Otherwise use the current test server when it has data.
   */
  async previewData(user: string, bot: string, sql?: string, where?: { server?: string; shared?: boolean; draft?: Draft }): Promise<{ tables: Array<{ name: string; columns: Array<{ name: string; type: string }>; rows: number }>; servers?: string[] } | PreviewQueryResult> {
    const { previewGeneration } = await this.worked(user, bot);
    const root = previewStore(bot, previewGeneration);
    if (where?.server !== undefined && where.shared) throw badRequest("server or shared, not both");
    const servers = await this.previewServers(root);
    if (where?.shared && !servers.length) await this.serverStorage(bot, where.draft);
    const copied = !where?.server && !where?.shared && servers.length ? await this.deps.copies?.read(user, bot).catch(() => null) : null;
    const current = copied?.copy?.guild ?? PREVIEW_GUILD;
    const store = where?.server !== undefined ? await this.previewServerStore(bot, root, where.server, servers, where)
      : !where?.shared && servers.includes(current) ? `${root}--g${current}` : root;
    // A server with no test data yet has no database: say so, without making one.
    if (store === null) {
      if (sql !== undefined) throw badRequest(`Server ${where!.server} has no test data yet: preview an event there first`);
      return { tables: [], servers };
    }
    const query = (text: string) => this.deps.dispatcher.previewQuery({ store, sql: text }).catch(error => {
      throw new ApiError(400, "query_failed", `The query failed: ${(error as Error).message}`);
    });
    if (sql !== undefined) {
      const text = sql.trim().replace(/;\s*$/, "");
      if (!/^(select|with)\b/i.test(text) || text.includes(";")) throw badRequest("Only one SELECT (or WITH … SELECT) statement: the test data is read here, not changed");
      return query(text);
    }
    // The bot's own tables: not SQLite's, nor camel's (_camel_deliveries, _camel_page_calls, _camel_migrations).
    const columns = await query(`select m.name as tbl, p.name as col, p.type as type from sqlite_schema m join pragma_table_info(m.name) p where m.type = 'table' and m.name not like 'sqlite\\_%' escape '\\' and m.name not like '\\_camel\\_%' escape '\\' order by m.name, p.cid`);
    const tables = new Map<string, Array<{ name: string; type: string }>>();
    for (const [table, column, type] of columns.rows) tables.set(String(table), [...(tables.get(String(table)) ?? []), { name: String(column), type: String(type ?? "") }]);
    const listed = where && store === root && servers.length ? { servers } : {};
    if (!tables.size) return { tables: [], ...listed };
    const names = [...tables.keys()];
    const countSqls = names.map(name => `select count(*) as n from "${name.replace(/"/g, '""')}"`);
    const rows = new Map<string, number>();
    if (typeof this.deps.dispatcher.previewQueryBatch === "function") {
      const batch = await this.deps.dispatcher.previewQueryBatch({ store, statements: countSqls.map(text => ({ sql: text })) }).catch(error => {
        throw new ApiError(400, "query_failed", `The query failed: ${(error as Error).message}`);
      });
      for (const [index, name] of names.entries()) rows.set(name, Number(batch[index]?.rows[0]?.[0] ?? 0));
    } else {
      const counts = await Promise.all(names.map(async (name, index) => {
        const result = await query(countSqls[index]!);
        return [name, Number(result.rows[0]?.[0] ?? 0)] as const;
      }));
      for (const [name, count] of counts) rows.set(name, count);
    }
    return { tables: [...tables].map(([name, cols]) => ({ name, columns: cols, rows: rows.get(name) ?? 0 })), ...listed };
  }

  /** The servers with a database under a preview generation's store (per-server storage), by id. */
  private async previewServers(root: string): Promise<string[]> {
    const { rows } = await this.deps.db.query<{ bot: string }>(
      "select shard_id as bot from bot_shard_storage where starts_with(shard_id, $1 || '--g') order by shard_id",
      [root],
    );
    return rows.map(row => row.bot.slice(root.length + 3)).filter(isSnowflake);
  }

  /** Refuses a bot whose code (the draft, else the saved code) doesn't have `storage: "server"`; code that doesn't build is let through. */
  private async serverStorage(bot: string, draft?: Draft): Promise<void> {
    const bundled = draft?.problems.length ? null : await this.bundle(bot, draft?.files).catch(() => null);
    if (bundled?.ok && bundled.manifest.storage !== "server") throw badRequest(NOT_SERVER_STORAGE);
  }

  /** A server's database under a preview generation's store: its id, or null when that server has no test data yet. */
  private async previewServerStore(bot: string, root: string, server: string, servers: string[], where: { draft?: Draft }): Promise<string | null> {
    if (!isSnowflake(server)) throw badRequest("server: a server's id");
    if (servers.includes(server)) return `${root}--g${server}`;
    await this.serverStorage(bot, where.draft);
    return null;
  }

  /** A file for the bot's test channel, to attach to a message there (its id), kept a week. */
  async uploadPreviewFile(user: string, bot: string, file: { name: string; contentType?: string; data: Uint8Array; voiceSeconds?: number }): Promise<PreviewFile> {
    const { previewGeneration } = await this.worked(user, bot);
    if (!this.deps.previewFiles) throw new ApiError(503, "files_unavailable", "Files in the test channel are not set up on this server");
    if (!file.data.byteLength) throw badRequest("The file is empty");
    if (file.data.byteLength > PREVIEW_FILE_LIMITS.bytes) throw new ApiError(413, "file_too_large", `A file is ${PREVIEW_FILE_LIMITS.bytes / 1024 / 1024} MB at most, as on Discord`);
    if (file.voiceSeconds !== undefined && !(file.voiceSeconds > 0 && file.voiceSeconds <= 1200)) throw badRequest("A voice message is up to 20 minutes");
    return this.deps.previewFiles.put(bot, previewGeneration, file);
  }

  /**
   * A file in one of the owner's bots' test channels (what a person attached there, or a bot's), by its id or its link
   * (`…/preview-files/<id>`), with its bytes: for camel-builder's save_file. Anyone else's, or one gone, is null.
   */
  async previewFileOf(owner: string, ref: string): Promise<{ bot: string; name: string; contentType: string; data: Uint8Array } | null> {
    const id = /(pf_[0-9a-f]{32})(?:[?#].*)?$/.exec(ref)?.[1];
    const file = id ? await this.deps.previewFiles?.read(id) : null;
    if (!file) return null;
    const { rowCount } = await this.deps.db.query("select 1 from app_bots where bot = $1 and owner = $2", [file.bot, owner]);
    return rowCount ? file : null;
  }

  /** A file from the bot whose preview the caller may run. */
  async previewFileOfBot(bot: string, ref: string) {
    const id = /(pf_[0-9a-f]{32})(?:[?#].*)?$/.exec(ref)?.[1];
    const file = id ? await this.deps.previewFiles?.read(id) : null;
    return file?.bot === bot ? file : null;
  }

  /** A message's attachments: files of the bot's test data (10 at most, as on Discord). */
/** The component with this custom id on a message the preview showed (its latest version), as written: its type, a button's `dm`, and the form it opens (`modal`). */
  private async component(bot: string, messageId: string, customId: string): Promise<{ type: string; dm?: boolean; modal?: string; channelTypes?: ChannelKind[] } | undefined> {
    const { rows } = await this.deps.db.query<{ actions: PreviewAction[] }>(
      "select actions from preview_runs where bot = $1 and (actions @> $2::jsonb or actions @> $3::jsonb) order by seq desc limit 1",
      [bot, JSON.stringify([{ id: messageId }]), JSON.stringify([{ messageId }])]);
    const message = rows[0]?.actions.flatMap(action => ("message" in action && (("id" in action && action.id === messageId) || ("messageId" in action && action.messageId === messageId)) ? [action.message] : [])).at(-1);
    type Written = { type?: string; customId?: string; dm?: boolean; modal?: string; channelTypes?: ChannelKind[]; components?: unknown[]; accessory?: unknown };
    const walk = (components: unknown[]): { type: string; dm?: boolean; modal?: string; channelTypes?: ChannelKind[] } | undefined => {
      for (const component of components as Written[]) {
        if (component?.customId === customId && component.type) {
          return { type: component.type, channelTypes: component.channelTypes, ...(component.dm ? { dm: true } : {}), ...(typeof component.modal === "string" ? { modal: component.modal } : {}) };
        }
        const inner = walk([...(component?.components ?? []), ...(component?.accessory ? [component.accessory] : [])]);
        if (inner) return inner;
      }
      return undefined;
    };
    return message ? walk([...(message.components ?? []), ...(message.layout ?? [])]) : undefined;
  }

  private async attachments(bot: string, generation: number, ids: string[] | undefined): Promise<PreviewFile[]> {
    if (!ids?.length) return [];
    if (ids.length > PREVIEW_FILE_LIMITS.files) throw badRequest(`A message has ${PREVIEW_FILE_LIMITS.files} files at most`);
    if (!this.deps.previewFiles) throw new ApiError(503, "files_unavailable", "Files in the test channel are not set up on this server");
    const found = await this.deps.previewFiles.find(bot, generation, ids);
    if (found.length !== ids.length) throw badRequest("A file is gone (files are kept a week, and a reset drops them): attach it again");
    return found;
  }

  /**
   * How a message in the bot's test channel reaches it, as Discord would deliver it: whether it addresses the bot
   * (`mentionsBot`: its name, prefix or mention, or a reply to it), and whether its text and files are blanked (`blank`:
   * under its own app without Message Content, Discord blanks a message that neither mentions nor replies to it).
   */
  private async heard(bot: string, content: string, reply: boolean): Promise<{ mentionsBot: boolean; blank: boolean }> {
    const { rows } = await this.deps.db.query("select a.name as app_name, a.flags from discord_bots d left join discord_apps a on a.application_id = d.app where d.bot = $1", [bot]);
    const profile = await this.deps.admin.directory.bot(bot);
    if (!profile) return { mentionsBot: true, blank: false };
    const appName = rows[0]?.app_name ?? undefined;
    if (profile.app && !messageContentOn(Number(rows[0]?.flags ?? 0))) {
      // Only a mention (or a reply) gets through with its text: naming the bot needs the text.
      const mentioned = reply || previewMentionsBot(profile, content, appName, { mentionOnly: true });
      return { mentionsBot: mentioned, blank: !mentioned };
    }
    return { mentionsBot: reply || previewMentionsBot(profile, content, appName), blank: false };
  }

  /** The test channel's runs written after `after` (a rev), waiting up to `waitMs` for one. */
  async previewRuns(user: string, bot: string, after: number, options: { waitMs?: number; signal?: AbortSignal } = {}) {
    await this.worked(user, bot);
    return this.runs.since(bot, after, options);
  }

  /**
   * One server's test data of a bot with per-server storage, emptied: its database in this preview generation is
   * deleted (the next preview there starts from its migrations), with the schedules and alarms set there. The shared
   * database, the other servers' and everything else of the generation stay.
   */
  async resetPreviewServer(user: string, bot: string, server: string, draft?: Draft): Promise<{ reset: boolean }> {
    const { previewGeneration } = await this.worked(user, bot);
    const root = previewStore(bot, previewGeneration);
    const store = await this.previewServerStore(bot, root, server, await this.previewServers(root), { draft });
    if (store === null) return { reset: false };
    await this.deps.dispatcher.destroy(store);
    await this.deps.db.query("delete from preview_schedules where bot = $1 and generation = $2 and guild = $3", [bot, previewGeneration, server]);
    return { reset: true };
  }

  /** A fresh preview database: later previews start from an empty one. The reset shows in the test channel. */
  async resetPreview(user: string, bot: string, actor: PreviewActor = "person"): Promise<PreviewRun> {
    await this.worked(user, bot);
    const { rows: [{ previous }] } = await this.deps.db.query("update app_bots set preview_generation = preview_generation + 1 where bot = $1 returning preview_generation - 1 as previous", [bot]);
    // The old generation is never opened again: delete its storage. Failing that, the reset still holds.
    await this.deps.dispatcher.destroy(previewStore(bot, previous)).catch(error => console.error(JSON.stringify({ type: "preview_destroy_failed", bot, generation: previous, error: (error as Error).message })));
    await this.deps.onPreviewReset?.(bot, previous).catch(error => console.error(JSON.stringify({ type: "preview_agents_reset_failed", bot, generation: previous, error: (error as Error).message })));
    await this.deps.db.query("delete from bot_config where bot = $1 and scope = $2", [bot, previewConfigScope(previous)]);
    await this.deps.db.query("delete from bot_guild_config where bot = $1 and scope = $2", [bot, previewConfigScope(previous)]);
    await this.schedules.drop(bot, previous);
    await this.server.drop(bot, previous);
    await this.deps.previewFiles?.drop(bot, previous).catch(error => console.error(JSON.stringify({ type: "preview_files_drop_failed", bot, error: (error as Error).message })));
    return this.runs.reset(bot, user, actor);
  }

  // Versions.

  async listVersions(bot: string) {
    const { rows } = await this.deps.db.query(`
      select v.version, v.label, v.created_at, v.manifest, r.version is not null as released, v.rolled_back_from, v.released_by, u.name as released_by_name,
        (v.snapshot is not null or v.commit_sha is not null) as has_sources,
        c.via as released_via
      from bot_versions v
        left join bot_releases r on r.bot = v.bot and r.version = v.version
        left join users u on u.id = v.released_by
        left join lateral (
          select h.via from bot_changes h
          where h.bot = v.bot and h.kind = 'released' and h.detail->>'version' = v.version::text
          order by h.id desc limit 1
        ) c on true
      where v.bot = $1 order by v.version desc`, [bot]);
    return rows.map(row => versionView(row));
  }

  /** Check the exact saved fix against its previous live code before a heal is approved or released. */
  async checkHealPublish(bot: string, base: number, files?: Record<string, string>): Promise<string | null> {
    const live = await this.deps.versions.released(bot);
    if (live?.version !== base) return "The heal base is no longer live";
    const before = await this.deps.drafts.version(bot, base);
    if (!before) return "The live sources are unavailable";
    const after = files ?? (await this.deps.drafts.saved(bot)).files;
    const reason = healDiffReason(diffFiles(codeOf(before), codeOf(after)));
    if (reason) return reason;
    const checked = await this.checkDraft({ files: after, problems: [], ignored: [] }, bot);
    return checked.ok ? null : "The heal check failed";
  }

  /**
   * Give a version a label (src/shared/version-label.ts), or take it off with null. 400 for a label that isn't one, 404
   * for no such version, 409 label_taken when another of the bot's versions has it.
   */
  async labelVersion(bot: string, version: number, label: string | null, by?: string) {
    if (label !== null) await this.checkLabel(bot, label, version);
    const set = await labelled(label, () => this.deps.versions.setLabel(bot, version, label));
    if (!set) throw notFound(`No version ${version}`);
    await recordChange(this.deps.db, bot, by, "version_label", { version, label });
    return (await this.listVersions(bot)).find(entry => entry.version === version)!;
  }

  private async checkLabel(bot: string, label: string, version?: number) {
    const problem = labelProblem(label);
    if (problem) throw badRequest(problem);
    const { rows: [taken] } = await this.deps.db.query("select version from bot_versions where bot = $1 and lower(label) = lower($2) and version is distinct from $3", [bot, label, version ?? null]);
    if (taken) throw labelTaken(label, taken.version);
  }

  /** Collaborators may not add, remove, or change manifest webhook declarations (webhooks are owner-only). */
  private async assertCollaboratorWebhookPolicy(bot: string, nextManifest: BotManifest, user?: string) {
    if (!user) return;
    const access = await botAccess(this.deps.db, user, bot);
    if (access?.role !== "collaborator") return;
    const live = await this.deps.versions.releasedManifest(bot);
    const normalize = (manifest?: BotManifest | null) =>
      [...(manifest?.webhooks ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    if (!isDeepStrictEqual(normalize(live?.manifest), normalize(nextManifest))) {
      throw ownerOnly("add, remove, or change webhooks");
    }
  }

  /**
   * Release saved code once it checks clean, or an existing version, with `label` when given (checked first: a bad or
   * taken one releases nothing). A heal also checks its scope and live base.
   */
  async release(bot: string, version?: number, user?: string, healBase?: number, label?: string) {
    // Before a version is made. publish checks again.
    await assertBotNotBanned(this.deps.db, bot);
    await this.deps.tierGates?.assertCanGoLive(bot, undefined, user);
    let number = version;
    let warnings: string[];
    // The label the version had before this release gave it one: none for a version made here.
    let earlierLabel: string | null = null;
    if (label !== undefined) await this.checkLabel(bot, label, version);
    if (number === undefined) {
      // A release needs a clean check, type errors included (a preview only needs the draft to run).
      const saved = await this.deps.drafts.saved(bot);
      if (healBase !== undefined) {
        const reason = await this.checkHealPublish(bot, healBase, saved.files);
        if (reason) throw new Error(reason);
      }
      const prepared = await this.prepareRelease(bot, saved.files, {
        user, label, snapshot: saved.snapshot,
        beforePin: manifest => this.assertCollaboratorWebhookPolicy(bot, manifest, user),
      });
      number = prepared.version;
      warnings = prepared.warnings;
    } else {
      const found = await this.deps.versions.get(bot, number);
      if (!found) throw notFound(`No version ${number}`);
      await this.assertCollaboratorWebhookPolicy(bot, found.manifest, user);
      await this.checkPageTier(bot, (found.pages ?? []).filter(page => !isGeneratedPage(page)).map(page => `ui/${page.id}.tsx`), user);
      await this.deps.tierGates?.assertManifestSchedules(bot, (found.manifest.schedules ?? []).map(s => s.name), this.deps.db, user);
      if (label !== undefined) {
        earlierLabel = (await this.deps.db.query("select label from bot_versions where bot = $1 and version = $2", [bot, number])).rows[0]?.label ?? null;
        await labelled(label, () => this.deps.versions.setLabel(bot, number!, label));
      }
      warnings = modelWarnings(found.manifest, { [`version ${number}`]: found.script });
    }
    if (healBase !== undefined) {
      const { rows: [created] } = await this.deps.db.query("select parent_version from bot_versions where bot = $1 and version = $2", [bot, number]);
      if (created?.parent_version !== healBase || (await this.deps.versions.released(bot))?.version !== healBase) throw new Error("The heal base is no longer live");
    }
    try { await this.publish(bot, number, healBase, user); }
    catch (error) {
      // A plan limit refused it (another bot took the owner's last live place after the first check): the label goes
      // back, unless something else changed it meanwhile, so the same labelled release works once there is room. A
      // version made here stays, unpublished.
      if (label !== undefined && planRefusal(error)) {
        await this.deps.db.query("update bot_versions set label = $3 where bot = $1 and version = $2 and label = $4", [bot, number, earlierLabel, label])
          .catch(failed => console.error(JSON.stringify({ type: "refused_release_label_failed", bot, version: number, error: (failed as Error).message })));
      }
      throw error;
    }
    await recordChange(this.deps.db, bot, user, "released", { version: number, ...(label ? { label } : {}), ...(version !== undefined ? { again: true } : {}), ...(healBase !== undefined ? { heal: true } : {}) });
    const released = (await this.listVersions(bot)).find(entry => entry.version === number)!;
    return { ...released, ...(warnings.length ? { warnings } : {}) };
  }

  /** The checks and pinned sources shared by a saved release and a template update. */
  private async prepareRelease(bot: string, files: Record<string, string>, options: {
    user?: string; label?: string; snapshot?: string | null | { baseSnapshot: string; removed?: readonly string[]; deferFastForward?: boolean }; sizes?: boolean;
    beforePin?: (manifest: BotManifest) => void | Promise<void>;
  }) {
    const sources = codeOf(files);
    const sizes = options.sizes ? sizeProblems(files).map(message => ({ message })) : [];
    const existingPages = await this.checkPageTier(bot, customPagePaths(files), options.user);
    const bundled = sizes.length ? { ok: false as const, problems: sizes } : await this.bundle(bot, files, existingPages);
    if (bundled.ok) await this.deps.tierGates?.assertManifestSchedules(bot, (bundled.manifest.schedules ?? []).map(s => s.name), this.deps.db, options.user);
    const steps = bundled.ok ? await this.stepsProblem(bot, bundled.manifest) : null;
    const problems = !bundled.ok ? bundled.problems : steps ? [{ file: ENTRY, message: steps }] : await this.types(sources);
    if (!bundled.ok || problems.length) {
      void recordPageRefusals(this.deps.db, bot, problems);
      throw new ApiError(422, "draft_invalid", `The draft has ${problems.length} problem${problems.length === 1 ? "" : "s"}: ${problems.slice(0, 3).map(problem => problem.message.split("\n")[0]).join("; ")}`, problems);
    }
    const storageProblem = await publicStorageProblem(this.deps.db, bot, bundled.manifest);
    if (storageProblem) throw new ApiError(422, "needs_server_storage", storageProblem);
    await options.beforePin?.(bundled.manifest);
    let pinnedRef: string | undefined;
    const made = await this.deps.drafts.withReleaseSnapshot(bot, files, options.snapshot, pin =>
      labelled(options.label ?? null, () => this.deps.versions.create(bot, bundled.script, bundled.manifest, async version => {
        pinnedRef = await pin(version);
        return {
          sourceHash: sourceHash(files), snapshot: pinnedRef,
          commitSha: pinnedRef,
          handlers: bundled.handlers, pages: bundled.pages,
          ...(bundled.sourceMap ? { sourceMap: bundled.sourceMap } : {}),
          ...(options.user ? { releasedBy: options.user } : {}), ...(options.label !== undefined ? { label: options.label } : {}),
        };
      })));
    if (pinnedRef && (options.snapshot === undefined || options.snapshot === null || typeof options.snapshot === "string")) {
      await this.deps.db.query(
        "update app_bots set saved_snapshot = $2, saved_hash = $3, saved_at = now(), server_storage_required = server_storage_required or $4 where bot = $1",
        [bot, pinnedRef, sourceHash(files), bundled.manifest.storage === "server"],
      );
    }
    return { version: made.version, commitSha: pinnedRef, warnings: [...bundled.warnings, ...modelWarnings(bundled.manifest, sources)] };
  }

  /** Read-only preview of what explicit sources add to the live manifest. */
  async sourceManifestChanges(bot: string, files: Record<string, string>, version: number) {
    const bundled = await this.bundle(bot, files);
    if (!bundled.ok) return null;
    const { rows: [live] } = await this.deps.db.query("select manifest from bot_versions where bot = $1 and version = $2", [bot, version]);
    return live ? manifestChanges(live.manifest, bundled.manifest) : null;
  }

  /**
   * Release explicit sources without saving them or touching the draft. The expected live version is checked again
   * after building, then fenced by publish's compare-and-set (also used by heals).
   */
  async releaseSources(bot: string, files: Record<string, string>, options: {
    user?: string; expectedVersion: number; beforePublish?: () => Promise<void>; unchangedManifest?: boolean; removed?: readonly string[]; skipFastForward?: boolean;
    /** What bot_changes records (by default a template update's "released"), and a check of the built manifest before a version is made. */
    change?: { kind: BotChangeKind; detail: Record<string, unknown> }; checkManifest?: (manifest: BotManifest) => void;
  }) {
    await assertBotNotBanned(this.deps.db, bot);
    const { rows: [base] } = await this.deps.db.query("select coalesce(commit_sha, snapshot) as source_ref, manifest from bot_versions where bot = $1 and version = $2", [bot, options.expectedVersion]);
    if (!base?.source_ref) throw new ApiError(503, "source_unavailable", "The live version's source snapshot was not recorded.");
    let changes!: ReturnType<typeof manifestChanges>;
    const prepared = await this.prepareRelease(bot, files, { ...options, sizes: true, snapshot: { baseSnapshot: base.source_ref, ...(options.removed ? { removed: options.removed } : {}), deferFastForward: true },
      beforePin: async manifest => {
        await this.assertCollaboratorWebhookPolicy(bot, manifest, options.user);
        changes = manifestChanges(base.manifest, manifest);
        if (options.unchangedManifest && changes.changed) {
          throw new ApiError(409, "manifest_changed", "The update changes the bot's manifest and needs the owner's request.");
        }
        options.checkManifest?.(manifest);
      },
    });
    const made = { ...prepared, manifestChanges: changes };
    await options.beforePublish?.();
    if ((await this.deps.versions.releasedMetadata(bot))?.version !== options.expectedVersion) {
      throw new ApiError(409, "changed_meanwhile", "The live version changed meanwhile; nothing was published.");
    }
    // A template update's (src/templates/update.ts): by the person who asked, or nobody for an automatic one. The team's
    // repair of database steps (src/app/migration-repair.ts) says its own.
    const record = () => recordChange(this.deps.db, bot, options.user, options.change?.kind ?? "released",
      { version: made.version, ...(options.change ? options.change.detail : { templateUpdate: true }) });
    const finalizeRefs = async () => {
      if (made.commitSha && typeof this.deps.drafts?.tagRelease === "function") {
        await this.deps.drafts.tagRelease(bot, made.version, made.commitSha);
        if (!options.skipFastForward && typeof this.deps.drafts?.fastForwardMain === "function") {
          await this.deps.drafts.fastForwardMain(bot, made.commitSha, base.source_ref);
        }
      }
    };
    try { await this.publish(bot, made.version, options.expectedVersion, options.user); }
    catch (error) {
      // Node.release changes the live pointer before its Discord/agent sync finishes. Keep that release undoable;
      // reporting it as an unapplied failure would lose both its history and the chance to undo it.
      const live = (await this.deps.versions.releasedMetadata(bot))?.version;
      if (live === made.version) {
        await finalizeRefs();
        await record();
        return { ...made, publishWarning: (error as Error).message };
      }
      if (live !== options.expectedVersion) throw new ApiError(409, "changed_meanwhile", "The live version changed meanwhile; the template update was stopped.");
      throw error;
    }
    await finalizeRefs();
    await record();
    return made;
  }

  /** Restore a release's saved sources and draft. A caller can leave a draft that changed meanwhile alone. */
  async restoreReleased(bot: string, version: number, clean?: () => Promise<boolean>): Promise<boolean> {
    const { rows: [recorded] } = await this.deps.db.query(`
      select coalesce(v.commit_sha, v.snapshot) as source_ref, v.commit_sha, v.snapshot, v.source_hash, b.saved_seq, b.saved_snapshot, b.saved_hash
      from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2`, [bot, version]);
    if (!recorded?.source_ref) throw new Error(`Version ${version}'s source was not recorded`);
    if (clean && !await clean()) return false;
    let restored: { seq: number; commit?: string };
    if (recorded.commit_sha && typeof this.deps.drafts.headCommit === "function"
      && await this.deps.drafts.headCommit(bot) === recorded.commit_sha) {
      restored = { seq: 0, commit: recorded.commit_sha };
    } else if (recorded.commit_sha && recorded.saved_snapshot && typeof this.deps.drafts.fastForwardMain === "function"
      && await this.deps.drafts.fastForwardMain(bot, recorded.commit_sha, recorded.saved_snapshot)) {
      restored = { seq: 0, commit: recorded.commit_sha };
    } else {
      restored = typeof this.deps.drafts.restoreRepo === "function"
        ? await this.deps.drafts.restoreRepo(bot, recorded.source_ref)
        : { seq: await this.deps.drafts.restore(bot, recorded.source_ref), commit: undefined };
    }
    const nextSnapshot = restored.commit ?? recorded.source_ref;
    const { rowCount } = await this.deps.db.query(`
      update app_bots set saved_snapshot = $2, saved_hash = $3, saved_seq = $4, saved_at = now(), updated_at = now()
      where bot = $1 and saved_seq is not distinct from $5 and saved_snapshot is not distinct from $6
        and saved_hash is not distinct from $7`,
      [bot, nextSnapshot, recorded.source_hash, restored.seq, recorded.saved_seq, recorded.saved_snapshot, recorded.saved_hash]);
    if (!rowCount) throw new Error("The saved code changed during the draft restore; its saved snapshot was kept.");
    return true;
  }

  /** Every release, template update and rollback publishes here: never a banned bot (src/app/bans.ts). */
  private async publish(bot: string, version: number, healBase?: number, actor?: string) {
    await assertBotNotBanned(this.deps.db, bot);
    const target = await this.deps.versions.get(bot, version);
    if (target) {
      const problem = await this.storageProblem(bot, target.manifest) ?? await publicStorageProblem(this.deps.db, bot, target.manifest);
      if (problem) throw new ApiError(422, "needs_server_storage", problem);
      const steps = await this.stepsProblem(bot, target.manifest);
      if (steps) throw new ApiError(422, "database_steps_dropped", steps);
    }
    try { await this.deps.release(bot, version, healBase, actor); }
    catch (error) {
      if (error instanceof ManifestError) throw new ApiError(422, "manifest_invalid", error.message);
      // camelRun refused one of its agents (an unknown model): its words, for the owner and camel-builder.
      if (error instanceof AgentRefusedError) throw new ApiError(422, "agents_refused", error.message);
      throw error;
    }
    if (typeof this.deps.drafts.tagRelease === "function") {
      const { rows: [verRow] } = await this.deps.db.query<{ commit_sha: string | null; snapshot: string | null }>(
        "select commit_sha, snapshot from bot_versions where bot = $1 and version = $2", [bot, version]);
      const commit = verRow?.commit_sha ?? (verRow?.snapshot && !verRow.snapshot.startsWith("snap_") ? verRow.snapshot : null);
      if (commit) await this.deps.drafts.tagRelease(bot, version, commit);
    }
    const { rows: [published] } = await this.deps.db.query("update app_bots set updated_at = now() where bot = $1 returning owner", [bot]);
    if (published?.owner) void this.deps.qualifyReferral?.(published.owner)
      .catch(error => console.error(JSON.stringify({ type: "referral_qualify_failed", owner: published.owner, error: (error as Error).message.slice(0, 200) })));
    if (this.deps.journey) await this.deps.journey.safely(() => this.deps.journey!.milestoneForBot(bot, "bot_created"));
  }

  /**
   * Roll back to `version`: a new version (the next number) with its script, manifest and sources, released as any
   * release is (schedules, commands). History only grows. The saved code becomes those sources, and so does the
   * builder's draft, so the builder starts from what runs.
   */
  async rollback(bot: string, version: number, user: string, options: { expectedVersion?: number; beforePublish?: () => Promise<void>; restoreIf?: (version: number) => Promise<boolean> } = {}) {
    await assertBotNotBanned(this.deps.db, bot);
    const [target, { rows: [recorded] }] = await Promise.all([
      this.deps.versions.get(bot, version),
      this.deps.db.query("select coalesce(commit_sha, snapshot) as source_ref, commit_sha, snapshot, source_hash from bot_versions where bot = $1 and version = $2", [bot, version]),
    ]);
    if (!target) throw notFound(`No version ${version}`);
    if (!recorded?.source_ref) throw new ApiError(409, "source_not_recorded", `Version ${version}'s source was not recorded, so it can't be rolled back to`);
    // Its script as built then, on the runtime as it is now (whose host API is meant to stay backward compatible): it
    // must still load, with the manifest it was released with, or nothing is released. The copy keeps the handlers it
    // has on this runtime.
    let handlers: HandlerName[];
    try {
      const pool = this.deps.pool;
      const loaded = await loadScript(target.script, { ...(pool ? { pool } : {}), ...(target.sourceMap ? { sourceMap: target.sourceMap } : {}) });
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(loaded.manifest)), target.manifest)) throw new BundleError("Its manifest changed", [{ message: "The script's manifest no longer matches the one it was released with" }]);
      handlers = loaded.handlers;
    } catch (error) {
      if (!(error instanceof BundleError)) throw error;
      if (options.restoreIf) throw new ApiError(409, "version_incompatible", `Version ${version} no longer runs on camel bots. The draft was left alone; roll back from the versions list instead.`, error.problems);
      // Its code goes into the builder's draft instead (the saved code stays), so camel-builder can fix it.
      const brought = await this.deps.drafts.bringBack(bot, version, recorded.source_ref).then(() => true, failed => {
        console.error(JSON.stringify({ type: "draft_bring_back_failed", bot, version, error: (failed as Error).message }));
        return false;
      });
      const next = brought
        ? "Its code is now in camel-builder's draft (the draft before it is kept): ask camel-builder to fix it, then save and publish."
        : "Ask the builder to bring its code back instead, then publish.";
      throw new ApiError(409, "version_incompatible", `Version ${version} no longer runs on camel bots as it is now (${error.problems.map(problem => problem.message.split("\n")[0]).join("; ")}). ${next}`, error.problems);
    }
    // Before a copy is made: going back to a version without the steps the databases ran fails every event.
    await this.assertCollaboratorWebhookPolicy(bot, target.manifest, user);
    const steps = await this.stepsProblem(bot, target.manifest, `Version ${version}`);
    if (steps) throw new ApiError(422, "database_steps_dropped", steps);
    const copy = await this.deps.versions.create(bot, target.script, target.manifest, {
      sourceHash: recorded.source_hash, snapshot: recorded.snapshot ?? recorded.source_ref,
      ...(recorded.commit_sha ? { commitSha: recorded.commit_sha } : {}),
      releasedBy: user, rolledBackFrom: version, handlers, pages: target.pages, ...(target.sourceMap ? { sourceMap: target.sourceMap } : {}),
    });
    await options.beforePublish?.();
    if (options.expectedVersion !== undefined && (await this.deps.versions.releasedMetadata(bot))?.version !== options.expectedVersion) {
      throw new ApiError(409, "changed_meanwhile", "You've published since; roll back from the versions list instead.");
    }
    try { await this.publish(bot, copy.version, options.expectedVersion, user); }
    catch (error) {
      if (options.expectedVersion === undefined) throw error;
      const live = (await this.deps.versions.releasedMetadata(bot))?.version;
      if (live !== copy.version) {
        if (live !== options.expectedVersion) throw new ApiError(409, "published_since", "You've published since; roll back from the versions list instead.");
        throw error;
      }
      console.error(JSON.stringify({ type: "rollback_publish_sync_failed", bot, version: copy.version, error: (error as Error).message }));
      if (recorded.commit_sha && typeof this.deps.drafts.tagRelease === "function") {
        await this.deps.drafts.tagRelease(bot, copy.version, recorded.commit_sha);
      }
    }
    await recordChange(this.deps.db, bot, user, "rolled_back", { version: copy.version, copyOf: version });
    // A version from before a template update added a module's page doesn't have it, and nobody deleted it: its record
    // goes, as an undo's does, so the page counts as never had and the owner's next request offers it again. A page the
    // owner took out after it was added (the version rolled back to was made after its record) stays out.
    await this.deps.db.query(`delete from bot_template_files f using bot_versions v
      where f.bot = $1 and v.bot = $1 and v.version = $2 and f.path like 'ui/%' and f.copied_at > v.created_at and not (f.path = any($3::text[]))`,
      [bot, version, (target.pages ?? []).map(page => `ui/${page.id}.tsx`)])
      .catch(error => console.error(JSON.stringify({ type: "rollback_page_records_failed", bot, version, error: (error as Error).message })));
    // A failed restore does not undo the release. Template undo also leaves a newly edited draft alone.
    if (options.restoreIf) {
      await this.restoreReleased(bot, copy.version, () => options.restoreIf!(copy.version))
        .then(restored => { if (!restored) console.error(JSON.stringify({ type: "rollback_draft_left_alone", bot, version: copy.version })); })
        .catch(error => console.error(JSON.stringify({ type: "draft_restore_failed", bot, version, error: (error as Error).message })));
    } else {
      await this.deps.db.query("update app_bots set saved_snapshot = $2, saved_hash = $3, saved_at = now() where bot = $1", [bot, recorded.source_ref, recorded.source_hash]);
      const doRestore = () => typeof this.deps.drafts.restoreRepo === "function"
        ? this.deps.drafts.restoreRepo(bot, recorded.source_ref)
        : this.deps.drafts.restore(bot, recorded.source_ref).then(seq => ({ seq, commit: undefined }));
      await doRestore()
        .then(async restored => {
          if (restored.commit) {
            await this.deps.db.query("update app_bots set saved_snapshot = $2 where bot = $1", [bot, restored.commit]);
          } else {
            await this.deps.db.query("update app_bots set saved_seq = $2 where bot = $1", [bot, restored.seq]);
          }
        })
        .catch(error => console.error(JSON.stringify({ type: "draft_restore_failed", bot, version, error: (error as Error).message })));
    }
    return (await this.listVersions(bot)).find(entry => entry.version === copy.version)!;
  }

  /**
   * Non-destructively reset the bot's draft HEAD (`refs/heads/main`) back to `"live"` (default), `"pre_brief"`
   * (HEAD before the most recent manager brief), or a released version number. Creates a forward restore commit
   * (preserving full Git history) and NEVER touches the live release. Returns `migrationWarning` if resetting
   * HEAD to an older version that drops applied SQLite migration steps.
   */
  async resetDraft(bot: string, options: { target?: "live" | "pre_brief" | number; user?: string } = {}) {
    await assertBotNotBanned(this.deps.db, bot);
    const target = options.target ?? "live";
    let targetCommit: string | null = null;
    let targetVersion: number | undefined;
    let briefId: string | undefined;

    const resolveRefOrCommit = async (repoId: string | null, refName: string | null, fallbackCommit: string | null) => {
      if (repoId && refName) {
        const repo = await this.deps.drafts.getRepo(bot).catch(() => null);
        const found = repo?.refs?.find(r => r.name === refName);
        if (found?.commit) return found.commit;
      }
      return fallbackCommit;
    };

    if (target === "live") {
      const { rows: [row] } = await this.deps.db.query<{ repo_id: string | null; version: number | null; commit_sha: string | null; snapshot: string | null }>(`
        select b.repo_id, r.version, v.commit_sha, v.snapshot
        from app_bots b left join bot_releases r using (bot) left join bot_versions v on v.bot = r.bot and v.version = r.version
        where b.bot = $1`, [bot]);
      if (!row?.version) throw new ApiError(409, "not_released", "This bot has no live version to reset the draft to.");
      targetVersion = row.version;
      const fallback = row.commit_sha && !row.commit_sha.startsWith("snap_") ? row.commit_sha : row.snapshot && !row.snapshot.startsWith("snap_") ? row.snapshot : null;
      targetCommit = await resolveRefOrCommit(row.repo_id, LIVE_REF, fallback);
      if (!targetCommit) throw new ApiError(409, "source_not_recorded", `Version ${row.version}'s source was not recorded, so the draft cannot be reset to it.`);
    } else if (target === "pre_brief") {
      const { rows: [brief] } = await this.deps.db.query<{ id: string; base_commit: string }>(
        "select id, base_commit from manager_briefs where bot = $1 and base_commit is not null order by created_at desc, id desc limit 1",
        [bot],
      );
      if (!brief?.base_commit) throw new ApiError(409, "no_pre_brief_commit", "No pre-brief checkpoint has been recorded for this bot yet.");
      targetCommit = brief.base_commit;
      briefId = brief.id;
    } else {
      if (!Number.isInteger(target) || target < 1) throw badRequest("target must be \"live\", \"pre_brief\", or a positive version number");
      const { rows: [row] } = await this.deps.db.query<{ repo_id: string | null; version: number; commit_sha: string | null; snapshot: string | null }>(
        "select b.repo_id, v.version, v.commit_sha, v.snapshot from bot_versions v join app_bots b using (bot) where v.bot = $1 and v.version = $2",
        [bot, target],
      );
      if (!row) throw notFound(`No version ${target}`);
      targetVersion = row.version;
      const fallback = row.commit_sha && !row.commit_sha.startsWith("snap_") ? row.commit_sha : row.snapshot && !row.snapshot.startsWith("snap_") ? row.snapshot : null;
      targetCommit = await resolveRefOrCommit(row.repo_id, versionRef(target), fallback);
      if (!targetCommit) throw new ApiError(409, "source_not_recorded", `Version ${target}'s source was not recorded, so the draft cannot be reset to it.`);
    }

    const label = target === "live" ? `live (v${targetVersion})` : target === "pre_brief" ? `pre-brief (${briefId})` : `v${target}`;
    const restored = typeof this.deps.drafts.restoreRepo === "function"
      ? await this.deps.drafts.restoreRepo(bot, targetCommit, { message: `Reset draft to ${label}` })
      : { seq: await this.deps.drafts.restore(bot, targetCommit), commit: undefined };

    let migrationWarning: string | undefined;
    try {
      const files = (await this.deps.drafts.saved(bot)).files;
      const hash = sourceHash(files);
      if (restored.commit) {
        await this.deps.db.query("update app_bots set saved_snapshot = $2, saved_hash = $3, saved_at = now(), updated_at = now() where bot = $1", [bot, restored.commit, hash]);
      } else {
        await this.deps.db.query("update app_bots set saved_snapshot = $2, saved_hash = $3, saved_seq = $4, saved_at = now(), updated_at = now() where bot = $1", [bot, targetCommit, hash, restored.seq]);
      }
      const bundled = await this.bundle(bot, files);
      if (bundled.ok) {
        const problem = await this.stepsProblem(bot, bundled.manifest, "The reset draft");
        if (problem) migrationWarning = problem;
      }
    } catch {
      // A non-bundling draft reset still succeeds; migration warnings are advisory.
    }

    await recordChange(this.deps.db, bot, options.user, "draft_reset", {
      target: String(target),
      ...(targetVersion !== undefined ? { version: targetVersion } : {}),
    });

    return {
      bot,
      target,
      targetCommit,
      commit: restored.commit ?? targetCommit,
      ...(targetVersion !== undefined ? { version: targetVersion } : {}),
      ...(briefId ? { briefId } : {}),
      ...(migrationWarning ? { migrationWarning } : {}),
    };
  }

  /**
   * Diff two refs/commits in the bot's CamelFS repository via CamelRun v2 `GET /v2/repos/:repoId/diff`.
   * Defaults to diffing live (`refs/camel/live` or live `bot_versions.commit_sha`) -> `refs/heads/main`.
   */
  async diffDraft(
    bot: string,
    options: { from?: string; to?: string; path?: string; statOnly?: boolean; maxBytes?: number } = {},
  ): Promise<CamelFsDiffResponse> {
    const { rows: [row] } = await this.deps.db.query<{ repo_id: string | null; version: number | null; commit_sha: string | null; snapshot: string | null; saved_snapshot: string | null }>(`
      select b.repo_id, r.version, v.commit_sha, v.snapshot, b.saved_snapshot
      from app_bots b left join bot_releases r using (bot) left join bot_versions v on v.bot = r.bot and v.version = r.version
      where b.bot = $1`, [bot]);
    if (!row) throw notFound(`No bot ${bot}`);
    if (!row.repo_id) {
      return { from: "", to: "", identical: true, summary: { added: 0, modified: 0, deleted: 0, totalFiles: 0 }, files: [], truncated: false };
    }
    const repo = await this.deps.drafts.getRepo(bot).catch(() => null);
    const resolveSpec = async (spec: string | undefined, role: "from" | "to"): Promise<string> => {
      if (!spec) {
        if (role === "to") return MAIN_REF;
        const liveRef = repo?.refs?.find(r => r.name === LIVE_REF);
        if (liveRef?.commit) return liveRef.commit;
        const liveCommit = row.commit_sha && !row.commit_sha.startsWith("snap_")
          ? row.commit_sha
          : row.snapshot && !row.snapshot.startsWith("snap_")
            ? row.snapshot
            : null;
        if (liveCommit) return liveCommit;
        if (row.saved_snapshot && !row.saved_snapshot.startsWith("snap_")) return row.saved_snapshot;
        throw new ApiError(409, "not_released", "This bot has no live version to diff against; specify `from` explicitly.");
      }
      if (spec === "live") {
        const liveRef = repo?.refs?.find(r => r.name === LIVE_REF);
        if (liveRef?.commit) return liveRef.commit;
        const liveCommit = row.commit_sha && !row.commit_sha.startsWith("snap_") ? row.commit_sha : null;
        if (liveCommit) return liveCommit;
        throw new ApiError(409, "not_released", "This bot has no live version to diff against.");
      }
      if (spec === "pre_brief") {
        const { rows: [brief] } = await this.deps.db.query<{ base_commit: string }>(
          "select base_commit from manager_briefs where bot = $1 and base_commit is not null order by created_at desc, id desc limit 1",
          [bot],
        );
        if (!brief?.base_commit) throw new ApiError(409, "no_pre_brief_commit", "No pre-brief checkpoint has been recorded for this bot yet.");
        return brief.base_commit;
      }
      const verMatch = /^v?(\d+)$/.exec(spec);
      if (verMatch) {
        const num = Number(verMatch[1]);
        const refMatch = repo?.refs?.find(r => r.name === versionRef(num));
        if (refMatch?.commit) return refMatch.commit;
        const { rows: [verRow] } = await this.deps.db.query<{ commit_sha: string | null; snapshot: string | null }>(
          "select commit_sha, snapshot from bot_versions where bot = $1 and version = $2", [bot, num]);
        if (!verRow) throw notFound(`No version ${num}`);
        const verCommit = verRow.commit_sha && !verRow.commit_sha.startsWith("snap_")
          ? verRow.commit_sha
          : verRow.snapshot && !verRow.snapshot.startsWith("snap_")
            ? verRow.snapshot
            : null;
        if (!verCommit) throw new ApiError(409, "source_not_recorded", `Version ${num}'s source was not recorded.`);
        return verCommit;
      }
      return spec;
    };

    const [from, to] = await Promise.all([resolveSpec(options.from, "from"), resolveSpec(options.to, "to")]);
    return this.deps.drafts.diffRepo(row.repo_id, {
      from,
      to,
      ...(options.path ? { path: options.path } : {}),
      ...(options.statOnly !== undefined ? { statOnly: options.statOnly } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    });
  }

  /** A version's files (path and size), when its sources were recorded (zero-blob `ls` on CamelFS). */
  async versionFiles(bot: string, version: number) {
    if (typeof this.deps.drafts.versionFileEntries === "function") {
      const entries = await this.deps.drafts.versionFileEntries(bot, version);
      if (entries) return entries;
      if (!(await this.deps.versions.get(bot, version))) throw notFound(`No version ${version}`);
      throw new ApiError(404, "source_not_recorded", `Version ${version}'s source was not recorded (it was released before camel-bots kept sources)`);
    }
    const sources = await this.recorded(bot, version);
    return Object.keys(sources).sort().map(path => ({ path, size: Buffer.byteLength(sources[path]) }));
  }

  /** Single file of a released version (single-file read on CamelFS; legacy snapshot fallback). */
  async readVersionFile(bot: string, version: number, path: string) {
    if (typeof this.deps.drafts.readVersionFile === "function") {
      const res = await this.deps.drafts.readVersionFile(bot, version, path);
      if (res.found) return { path, content: res.content };
      if (res.reason === "no_version") throw notFound(`No version ${version}`);
      if (res.reason === "no_source") throw new ApiError(404, "source_not_recorded", `Version ${version}'s source was not recorded (it was released before camel-bots kept sources)`);
      throw notFound(`Version ${version} has no file ${path}`);
    }
    const content = (await this.recorded(bot, version))[filePath(path)];
    if (content === undefined) throw notFound(`Version ${version} has no file ${path}`);
    return { path, content };
  }

  /** A zip of a version's sources in a folder `<name>-v<version>/`, with camel-bots-version.json describing it. */
  async versionArchive(bot: string, version: number) {
    const sources = await this.recorded(bot, version);
    const { rows: [row] } = await this.deps.db.query(`
      select d.name, v.created_at, v.manifest, v.source_hash, v.rolled_back_from, u.name as released_by_name
      from bot_versions v join discord_bots d using (bot) left join users u on u.id = v.released_by where v.bot = $1 and v.version = $2`, [bot, version]);
    const folder = `${row.name}-v${version}`;
    const paths = Object.keys(sources).sort();
    const manifest = {
      bot, name: row.name, version, createdAt: iso(row.created_at), releasedBy: row.released_by_name ?? null, rolledBackFrom: row.rolled_back_from,
      entry: ENTRY, commands: (row.manifest.commands ?? []).map((command: { name: string; group?: string }) => commandPath(command)),
      schedules: (row.manifest.schedules ?? []).map((schedule: { name: string }) => schedule.name), sourceHash: row.source_hash, files: paths,
    };
    return {
      filename: `${folder}.zip`,
      zip: zip([...paths.map(path => ({ path: `${folder}/${path}`, content: sources[path] })), { path: `${folder}/camel-bots-version.json`, content: `${JSON.stringify(manifest, null, 2)}\n` }], new Date(row.created_at)),
    };
  }

  /** A version's sources: 404 when there is no such version, or when they were not recorded (versions released before they were). */
  private async recorded(bot: string, version: number) {
    const sources = await this.deps.drafts.version(bot, version);
    if (sources) return sources;
    if (!(await this.deps.versions.get(bot, version))) throw notFound(`No version ${version}`);
    throw new ApiError(404, "source_not_recorded", `Version ${version}'s source was not recorded (it was released before camel-bots kept sources)`);
  }

  // Discord bindings.

  /**
   * Bind the bot to channels of a guild the user manages, where the app is: one, or several at once (one listing of the
   * server's channels from Discord, one binding), or every channel there (ALL_CHANNELS: the ones its app can view,
   * made later too), which replaces its channels there. A channel added where it hears every channel changes nothing.
   * Changes to one bot's channels go one at a time on a node, each adding to what the last left; calls at once
   * (camel-builder adds channels in parallel) share one listing, which Discord limits per server.
   */
  /**
   * `auto`: every channel picked by the install (a voice bot that reads none, GuildBot.auto), not by its owner. A
   * channel picked into a server where it has one of those, or every channel its own app's joining gave it
   * (Binding.joined), takes its place; every channel picked by its owner stays.
   * `save` commits public consent with the binding, after Discord checks; it does only database work.
   */
  async bind(bot: string, guild: string, channel: string | string[] | typeof ALL_CHANNELS, options: { voice?: boolean; auto?: boolean; by?: string; public?: boolean; save?: (sql?: Sql) => Promise<void> } = {}) {
    // Every add to a server or channel comes here (add, the web, camel-builder, public links): never a banned bot's.
    await assertBotNotBanned(this.deps.db, bot);
    const all = channel === ALL_CHANNELS;
    const wanted = all ? [] : [...new Set(typeof channel === "string" ? [channel] : channel)];
    if (!all && !wanted.length) throw badRequest("Name a channel to add the bot to");
    // Every channel, too, is checked against the listing: it fails as a channel would where the app isn't.
    const listing = await this.guildChannels(guild, bot, options.by);
    const infos = await Promise.all(wanted.map(id => this.channel(guild, id, bot, listing, options)));
    const previous = this.binding.get(bot) ?? Promise.resolve();
    // The channels it wasn't in yet (every channel: whether it wasn't in all of them), for the change log.
    let added = [] as string[] | "all";
    const run = previous.catch(() => undefined).then(async () => {
      const current = await this.deps.admin.directory.binding(bot, guild);
      if (!options.save && !all && current?.all && !current.auto && !current.joined) return;
      const gates = this.deps.tierGates;
      try {
        if (!current && gates?.enabled) {
          // Other Workers bind independently. The count and insert share the same lock as public consent.
          await transaction(this.deps.db, async sql => {
            await lockPublicBot(sql, bot);
            const { rows: [row] } = await sql.query(`select owner, exists (
              select 1 from discord_bindings where bot = $1 and guild = $2
            ) as bound from app_bots where bot = $1`, [bot, guild]);
            if (row && !row.bound) await gates.assertCanBindNewServer(row.owner, bot, guild, sql, options.by ?? (options.public ? null : undefined));
            if (options.save) await options.save(sql);
            else await bindChannels(sql, bot, guild, all ? ALL_CHANNELS : wanted, { auto: all && options.auto === true }, true);
          });
          if (options.save || !(await this.deps.admin.directory.bot(bot))?.app) await this.deps.admin.registrar.syncGuild(guild, bot);
        } else if (options.save) {
          await options.save();
          await this.deps.admin.registrar.syncGuild(guild, bot);
        } else await bindBot(this.deps.admin, bot, guild, all ? ALL_CHANNELS : [...new Set([...current?.channels ?? [], ...wanted])], { auto: all && options.auto === true });
      }
      catch (error) { throw this.conflict(error); }
      added = all ? (current?.all && !current.auto && !current.joined ? [] : "all") : wanted.filter(id => current?.all || !current?.channels.includes(id));
    });
    this.binding.set(bot, run);
    try { await run; }
    finally { if (this.binding.get(bot) === run) this.binding.delete(bot); }

    // Every channel's names, for its Activity: the listing has them.
    const named = all ? listing.channels : infos;
    await this.deps.db.query(`
      insert into bot_channels (channel, guild, name) select * from unnest($1::text[], $2::text[], $3::text[])
      on conflict (channel) do update set name = excluded.name, updated_at = now()`,
      [named.map(info => info.id), named.map(() => guild), named.map(info => info.name)]);
    const owner = (await this.deps.db.query("select owner from app_bots where bot = $1", [bot])).rows[0].owner as string;
    // The funnel's install step (src/ops).
    void opsEvent(this.deps.db, "bot_bound", bot, { owner, guild });
    // Every channel picked by an install (auto) is the install's, not a person's pick: recorded all the same, as auto.
    if (added === "all") await recordChange(this.deps.db, bot, options.by, "channel_added", { guild, all: true, ...(options.auto ? { auto: true } : {}) });
    else if (added.length) await recordChange(this.deps.db, bot, options.by, "channel_added", { guild, ...(added.length === 1 ? { channel: added[0] } : { channels: added }) });
    // Its first go-live (src/api/first-users.ts), with where its hello would go: the channel picked, or in every channel,
    // #general, else the server's system channel, else the first it can view (asked only at its first go-live).
    const hello = all ? async () => helloChannelOf(listing.channels, await this.systemChannel(guild, bot, options.by))?.id ?? null : wanted[0]!;
    await (options.public ? undefined : this.deps.firstUsers?.wentLive(bot, owner, guild, hello))
      ?.catch(error => console.error(JSON.stringify({ type: "went_live_failed", bot, error: (error as Error).message })));
    if (this.deps.journey) await this.deps.journey.safely(() => this.deps.journey!.milestoneForBot(bot, "bot_added_to_server"));
    return this.get(owner, bot);
  }

  /**
   * An install this person authorized on Discord's screen (the install callback), kept in bot_installs: the ChatGPT app's
   * card offers that server again, and picks the channel for a bot added a moment ago. `via`: where its link was made.
   */
  async recordInstall(owner: string, bot: string, guild: string, app: string | null, via: string | null, verified: boolean): Promise<void> {
    const transfers = await hasTransferSchema(this.deps.db);
    await this.deps.db.query(`insert into bot_installs (guild, owner, bot, app, via${transfers ? ", installer_verified_at" : ""})
      select $1, id, $3, $4, $5${transfers ? ", case when $6::boolean then now() end" : ""} from users where id = $2`, [guild, owner, bot, app, via, ...(transfers ? [verified] : [])]);
  }

  /**
   * Add the bot to a channel the way "Add to Discord" does: release the draft first when nothing is released yet, or
   * when it isn't in Discord and there are changes to publish (adding a channel to a live bot changes nothing else).
   */
  async add(user: string, bot: string, guild: string, channel: string | typeof ALL_CHANNELS, options: { auto?: boolean; afterRelease?: () => Promise<void> } = {}) {
    // Before its release. bind checks again.
    await assertBotNotBanned(this.deps.db, bot);
    const current = await this.get(user, bot);
    // Every channel by its app's joining (`joined`) isn't a place picked: a channel picked there replaces it.
    const there = current.bindings.find(binding => binding.guildId === guild && ((binding.allChannels && !binding.joined) || binding.channelId === channel));
    // In channels there its owner picked already (or every one): the install changes nothing, never turning them into its own.
    const alreadyPicked = options.auto && current.bindings.some(binding => binding.guildId === guild && !binding.auto && !binding.joined);
    if (!there && !alreadyPicked) {
      const newer = current.releasedVersion !== null && (await this.deps.db.query("select 1 from bot_versions where bot = $1 and version > $2 limit 1", [bot, current.releasedVersion])).rows.length > 0;
      if (current.releasedVersion === null || (!current.bindings.length && (current.draftChanged || newer))) await this.release(bot, undefined, user);
    }
    await options.afterRelease?.();
    if (alreadyPicked) return current;
    return this.bind(bot, guild, channel, { auto: options.auto, by: user });
  }

  /**
   * What the bot asks its servers for on Discord's screen (botPermissions): its newest version's manifest's, the one
   * an install releases (or has released); on the shared app, Change Nickname and Manage Webhooks too (its look in
   * Discord). `on`: for that kind of app (an own app's install link while the bot is still on the shared app), else the
   * one it runs on.
   */
  async permissions(bot: string, on?: "shared" | "own"): Promise<bigint> {
    const { rows } = await this.deps.db.query("select manifest from bot_versions where bot = $1 order by version desc limit 1", [bot]);
    const shared = on ? on === "shared" : !(await this.deps.admin.directory.bot(bot))?.app;
    return botPermissions(rows[0]?.manifest, { sharedApp: shared });
  }

  /** Its own app's "Add to my apps" link when its release has a `userInstall` command; null otherwise (and on the camel app). */
  async userInstallLink(bot: string): Promise<string | null> {
    const app = (await this.deps.admin.directory.bot(bot))?.app;
    if (!app) return null;
    const manifest = await this.deps.admin.directory.manifest(bot);
    return manifest?.commands?.some(command => command.userInstall === true) ? userInstallUrl(app) : null;
  }

  /**
   * What a link that adds the bot to a server on the shared app (or grants it more there) asks for: its permissions and
   * every other shared-app camel bot's there (sharedAppPermissions). When camel is in that server already, Discord sets
   * its role to exactly what is ticked, so the bot's alone would take away what the others need.
   */
  async serverPermissions(guild: string, bot: string, released?: bigint): Promise<bigint> {
    return (released ?? await this.permissions(bot, "shared")) | await sharedAppPermissions(this.deps.db, guild, released === undefined ? [bot] : [], released === undefined ? [] : [bot], released !== undefined);
  }

  /**
   * The bots in a channel, whoever owns them and whichever app they run under (its name, for one of their own), and
   * those that hear every channel of its server (`all`).
   */
  async inChannel(guild: string, channel: string): Promise<Array<{ id: string; name: string; app: string | null; all?: true }>> {
    const { rows } = await this.deps.db.query(`
      select g.bot, d.name, a.name as app, g.all_channels from discord_bindings g join discord_bots d using (bot) left join discord_apps a on a.application_id = d.app
      where g.guild = $1 and ($2 = any(g.channels) or g.all_channels) order by d.name`, [guild, channel]);
    return rows.map(row => ({ id: row.bot, name: row.name, app: row.app ?? null, ...(row.all_channels ? { all: true as const } : {}) }));
  }

  /**
   * What a shared-app link with no server picked asks for: the bot's permissions and every shared-app camel bot's in
   * the servers the user's own shared-app bots are in (where camel is, so where Discord sets its role to what is
   * ticked: the bot's alone would take away what the others there need). A server picked on Discord's screen instead
   * isn't known until it comes back.
   */
  async unpickedPermissions(user: string, bot: string): Promise<bigint> {
    const { rows } = await this.deps.db.query(`
      select distinct g.guild from discord_bindings g join app_bots b using (bot) join discord_bots d using (bot)
      where b.owner = $1 and d.app is null
        and not exists (select 1 from bot_public_servers p where p.bot = g.bot and p.guild = g.guild) limit 50`, [user]);
    let permissions = await this.permissions(bot, "shared");
    for (const row of rows) permissions |= await sharedAppPermissions(this.deps.db, row.guild, [bot]);
    return permissions;
  }

  /**
   * What adding the bot to a server asks next, from its newest version (the one an install releases, or has): whether it
   * needs a text channel picked (a voice bot whose code reads no channel's messages doesn't: shared/next-steps.ts), and
   * how people use it in a call (null: it doesn't listen).
   */
  async nextSteps(bot: string): Promise<{ needsChannel: boolean; voice: VoiceUse | null }> {
    const { rows: [row] } = await this.deps.db.query<{ manifest: StepsManifest | null; script: string | null; blob_key: string | null; handlers: string[] | null }>(
      "select manifest, script, blob_key, handlers from bot_versions where bot = $1 order by version desc limit 1", [bot]);
    const profile = await this.deps.admin.directory.bot(bot);
    if (!row || !profile) return { needsChannel: true, voice: null };
    const script = row.script != null || row.blob_key
      ? (await loadVersionBlob(this.deps.versions?.objects ?? getVersionBlobStore(this.deps.db), row)).script
      : "";
    return {
      needsChannel: needsChannel(row.manifest, row.handlers),
      voice: voiceUse({ name: profile.name, sharedApp: !profile.app }, row.manifest, script, row.handlers),
    };
  }

  async syncServer(bot: string, guild: string, lane: CommandWorkLane = "interactive"): Promise<void> {
    await this.deps.admin.registrar.syncGuild(guild, bot, lane);
  }

  async unbindServer(bot: string, guild: string): Promise<void> {
    await unbindBot(this.deps.admin, bot, guild);
  }

  /**
   * Take the bot out of one channel, or out of every channel (ALL_CHANNELS: where it hears all of them, it can't leave
   * one alone). Returns the server's channels it is still in: with none, it is out of the server.
   */
  async unbind(bot: string, guild: string, channel: string | typeof ALL_CHANNELS, by?: string): Promise<string[]> {
    const binding = await this.deps.admin.directory.binding(bot, guild);
    if (binding?.all) {
      if (channel !== ALL_CHANNELS) throw new ApiError(409, "all_channels", "The bot hears every channel in that server: remove All channels to take it out of the server, then add the channels you want");
      await unbindBot(this.deps.admin, bot, guild);
      await recordChange(this.deps.db, bot, by, "channel_removed", { guild, all: true });
      return [];
    }
    const current = binding?.channels ?? [];
    if (!current.includes(channel)) throw notFound(channel === ALL_CHANNELS ? "The bot doesn't hear every channel in that server" : "The bot is not in that channel");
    const rest = current.filter(entry => entry !== channel);
    if (rest.length) await bindBot(this.deps.admin, bot, guild, rest);
    else await unbindBot(this.deps.admin, bot, guild);
    await recordChange(this.deps.db, bot, by, "channel_removed", { guild, channel, ...(rest.length ? {} : { leftServer: true }) });
    return rest;
  }

  /**
   * The guild's text channels the app can view, as it sees them: the bot's own app when it has one (`bot`), else the
   * shared one. Private channels it can't view are left out (`guildChannels`): picking one would add the bot where it
   * hears nothing.
   */
  async channels(guild: string, bot?: string, options: { voice?: boolean; actor?: string } = {}): Promise<Array<{ id: string; name: string; category: string | null; voice?: true }>> {
    const listing = await this.guildChannels(guild, bot, options.actor);
    // `voice`: its voice and stage channels too, after the text ones, whose text chat the bot can be in.
    return options.voice ? [...listing.channels, ...listing.voice.map(channel => ({ ...channel, voice: true as const }))] : listing.channels;
  }

  /** A server's system channel (where Discord says who joined), as the bot's app sees the server; null when none, or unknown. */
  async systemChannel(guild: string, bot?: string, actor?: string): Promise<string | null> {
    const { rest } = await this.guildChannels(guild, bot, actor);
    const found = await rest.get<{ system_channel_id?: string | null }>(`/guilds/${guild}`).catch(() => null);
    return found?.system_channel_id ?? null;
  }

  /**
   * `channels`, the ids of the text channels left out because the app can't view them (only while Discord still lists
   * them: from 2026-11-16 GET /guilds/{id}/channels omits them itself), and the REST client and own app used.
   */
  private async guildChannels(guild: string, bot?: string, actor?: string) {
    const app = bot ? (await this.deps.admin.directory.bot(bot))?.app : undefined;
    const key = JSON.stringify([app, guild, actor && bot, actor]);
    const pending = this.listings.get(key);
    if (pending) return pending;
    const listing = this.listGuildChannels(guild, app ?? undefined, actor && bot ? rest => rest.within({ who: () => bot, actor: () => actor }) : undefined);
    this.listings.set(key, listing);
    try { return await listing; }
    finally { if (this.listings.get(key) === listing) this.listings.delete(key); }
  }

  /** The REST client of the bot's app (its own app's when it has one, else the shared one), with nothing asked of Discord. */
  /** An MCP grant has no Discord user token. Verify Manage Server with the bot's view of the member. */
  async managesInstallServer(person: string, app: string | null, guild: string, bot: string): Promise<boolean> {
    const rest = await this.restOf(app);
    const options = { retries: 0, who: () => bot, actor: () => person, remember: false };
    const server = await rest.get<{ id: string; owner_id: string; roles: RawRole[] }>(`/guilds/${guild}`, options);
    if (server.id !== guild) return false;
    if (server.owner_id === person) return true;
    const member = await rest.get<{ roles: string[]; communication_disabled_until?: string }>(`/guilds/${guild}/members/${person}`, options);
    return memberPermissions({ id: guild, owner: server.owner_id }, server.roles,
      { id: person, roles: member.roles, timedOutUntil: Date.parse(member.communication_disabled_until ?? "") }, null).includes("manageServer");
  }

  private async appRest(bot: string): Promise<{ rest: DiscordRest; app: string | null }> {
    const app = (await this.deps.admin.directory.bot(bot))?.app ?? null;
    return { rest: await this.restOf(app), app };
  }

  /** As `appRest`, for an app already known (null: the shared one). */
  private async restOf(app: string | null): Promise<DiscordRest> {
    if (!app) return this.deps.rest;
    try { return (await this.deps.admin.apps!.client(app)).rest; }
    catch (error) { throw this.conflict(error); }
  }

  /** `patient`: what a picker check's listing asks Discord through (pickerRest); else the app's client as it is. */
  private async listGuildChannels(guild: string, app: string | undefined, patient?: (rest: DiscordRest) => DiscordRest) {
    let rest = this.deps.rest, client: AppClient | undefined;
    if (app) {
      try { client = await this.deps.admin.apps!.client(app); rest = client.rest; }
      catch (error) { throw this.conflict(error); }
    }
    if (patient) rest = patient(rest);
    let channels: RawGuildChannel[];
    try { channels = await rest.get(`/guilds/${guild}/channels`); }
    catch (error) {
      const failure = channelsError(error, !!app);
      console.error(JSON.stringify({
        type: "channels_failed", guild, app: app ?? null, code: failure.code,
        discordStatus: error instanceof DiscordApiError ? error.status : null, discordCode: error instanceof DiscordApiError ? error.code ?? null : null,
        error: error instanceof DiscordApiError ? null : error instanceof Error ? error.name : String(error),
      }));
      // A listing can only mark the app absent. Only a gateway departure removes public bindings.
      if (failure.code === "app_not_installed" && !app) await this.deps.admin.directory.guildRemoved(guild);
      throw failure;
    }
    const categories = new Map(channels.filter(channel => channel.type === 4).map(channel => [channel.id, channel]));
    const text = channels.filter(channel => channel.type === 0 || channel.type === 5);
    // Voice and stage channels have a text chat too: camel-builder's list_channels and add_channel offer them (#304).
    const voice = channels.filter(channel => channel.type === 2 || channel.type === 13);
    // Every kind a channel setting may offer (forums, media, categories too): the same view check decides what it sees.
    const kinds = channels.filter(channel => Object.hasOwn(PICKER_KINDS, channel.type));
    const { hidden, unsure, roles } = await unviewable(guild, rest, client?.botUserId, kinds);
    // Under their categories in Discord's order (uncategorized ones first).
    const order = (channel: { position?: number; parent_id?: string | null }) => [channel.parent_id ? (categories.get(channel.parent_id)?.position ?? 0) + 1 : 0, channel.position ?? 0];
    const sorted = (list: RawGuildChannel[]) => list.filter(channel => !hidden.has(channel.id))
      .sort((a, b) => { const [x, y] = [order(a), order(b)]; return x[0] - y[0] || x[1] - y[1]; });
    const named = (channel: RawGuildChannel) => ({ id: channel.id, name: channel.name, category: (channel.parent_id && !isObfuscated(categories.get(channel.parent_id)) && categories.get(channel.parent_id)?.name) || null });
    const listed = (list: RawGuildChannel[]) => sorted(list).map(named);
    // A setting's channels fail closed: one whose view check couldn't be made isn't offered, nor accepted at save.
    const all = sorted(kinds).filter(channel => !unsure.has(channel.id)).map(channel => ({ ...named(channel), kind: PICKER_KINDS[channel.type]!,
      everyone: everyoneOverwrites(guild, channel, channel.parent_id ? categories.get(channel.parent_id) ?? null : undefined) }));
    return { channels: listed(text), voice: listed(voice), all, viewChecked: unsure.size === 0, hidden, rest, app: app ?? null, roles };
  }

  /**
   * A server's channels a channel setting may offer, as the bot's app sees them (`guildChannels`: its own app or the
   * shared one; channels it can't view left out), every kind but threads. Names are kept CONFIG_LABELS_MS per app and
   * server, for the pickers' repeated reads; `fresh` asks Discord again (a save checking an id the copy doesn't know).
   * Who may see them is the caller's to decide (GuildAccess.pickerAccess). Discord failing is channelsError's answer.
   */
  async configChannels(guild: string, bot: string, fresh = false): Promise<ConfigChannel[]> {
    return this.labels("channels", guild, bot, fresh, async () => offeredChannels(guild, await this.guildChannels(guild, bot)));
  }

  /**
   * A server's active threads, for a page's channel field that takes threads (docs/design/pages.md §10, "Pickers"):
   * through the bot's app, as `configChannels` reads, and only those whose parent `configChannels` offers. A private
   * thread only when Discord says the app is in it: else whether the app can see it isn't known, and it is left out, as a
   * channel whose view check couldn't be made is. Archived threads aren't offered. One read of Discord's active threads
   * per app and server: kept CONFIG_LABELS_MS (`labels`); and, as the picker check's lists, at most once per app and
   * server in PICKER_REREAD_MS whoever asks (`reread`), a read under way or one that ended in that time answering the
   * others, its failure too: a server that refuses isn't asked again on each request (security review of threads, L1).
   */
  async configThreads(guild: string, bot: string): Promise<ConfigThread[]> {
    const app = (await this.deps.admin.directory.bot(bot))?.app ?? null;
    const key = `threads:${app ?? ""}:${guild}`, kept = this.configLabels.get(key);
    if (kept && kept.at > Date.now() - CONFIG_LABELS_MS) return kept.value as ConfigThread[];
    return this.reread(key, () => this.labels("threads", guild, bot, true, async () => {
      const [channels, active] = await Promise.all([this.configChannels(guild, bot), this.restOf(app).then(async rest => {
        try { return await rest.get<{ threads?: RawThread[]; members?: Array<{ id?: string }> }>(`/guilds/${guild}/threads/active`); }
        catch (error) { throw channelsError(error, !!app); }
      })]);
      const offered = new Set(channels.map(channel => channel.id));
      const joined = new Set((active.members ?? []).map(member => member.id));
      const value = (active.threads ?? []).filter(thread => THREAD_TYPES.has(thread.type) && !thread.thread_metadata?.archived
        && !!thread.parent_id && offered.has(thread.parent_id) && (thread.type !== PRIVATE_THREAD || joined.has(thread.id)))
        .map(thread => ({ id: thread.id, name: thread.name, parent: thread.parent_id! }));
      return { value, keep: true };
    }));
  }

  /**
   * A server's roles a role setting may offer, highest first: never @everyone, nor a bot's or integration's own (managed).
   * As `configChannels`, read through the bot's app alone (`appRest`), without listing the server's channels.
   */
  async configRoles(guild: string, bot: string, fresh = false): Promise<ConfigRole[]> {
    return this.labels("roles", guild, bot, fresh, async () => {
      const { rest, app } = await this.appRest(bot);
      return { value: await offeredRoles(guild, rest, !!app), keep: true };
    });
  }

  async pickerEmojis(guild: string, bot: string, ids: readonly string[], spend: () => void, waiting?: () => void): Promise<ConfigEmoji[]> {
    return this.pickerList("emojis", guild, bot, ids, async app => ({ value: await offeredEmojis(guild, pickerRest(await this.restOf(app), spend), !!app), keep: true }), waiting);
  }

  /** Display names include managed roles. A separate copy can never admit them to a role picker. */
  async pageRoles(guild: string, bot: string, spend: () => void): Promise<ConfigRole[]> {
    return this.pickerList("displayRoles", guild, bot, [], async app => ({ value: await offeredRoles(guild, pickerRest(await this.restOf(app), spend), !!app, true), keep: true }));
  }

  /**
   * A page call's picker check (docs/design/pages.md §10, "Pickers"): the server's channels as `configChannels` offers
   * them, to look `ids` up in. See `pickerList` for when Discord is asked; `spend` is told of each request this asker's
   * read sends. `waiting` runs before an uncached lookup or a shared lookup still in flight.
   */
  async pickerChannels(guild: string, bot: string, ids: readonly string[], spend: () => void, waiting?: () => void): Promise<ConfigChannel[]> {
    return this.pickerList("channels", guild, bot, ids, async app => offeredChannels(guild, await this.listGuildChannels(guild, app ?? undefined, rest => pickerRest(rest, spend))), waiting);
  }

  /** As `pickerChannels`, the roles a role setting may offer (`configRoles`). */
  async pickerRoles(guild: string, bot: string, ids: readonly string[], spend: () => void, waiting?: () => void): Promise<ConfigRole[]> {
    return this.pickerList("roles", guild, bot, ids, async app => ({ value: await offeredRoles(guild, pickerRest(await this.restOf(app), spend), !!app), keep: true }), waiting);
  }

  /**
   * A page call's picker check of a channel id its list lacks, for a field that takes threads (docs/design/pages.md §10,
   * "Pickers"): whether Discord says it is a thread of `guild` (a thread type, and that server's `guild_id`). One read
   * of the channel, through the bot's app as `listGuildChannels` reads, under the lists' rule (`reread`): at most once
   * per id, app and server in PICKER_REREAD_MS whoever asks, a read under way or one that ended in that time answering
   * the others, its failure too. Gone, not the app's to see, or not an id: false. Discord failing is channelsError's
   * answer. The caller pays before it asks for an id `pickerThreadsKnown` can't answer (PageRoutes.checkFields,
   * PICKER_THREAD_CHECKS); `spend`, for one it could, is told of a request its read sends after all (that memory ended
   * between the two).
   *
   * Another server's channel is a 403, which counts against the node's address (invalid-requests.ts). So the read is the
   * bot's page traffic (`<bot>:page`, as the host's page lookups are), and the guard holds that bot's checks long before
   * the node's ceiling: false, the usual refusal. A hold of the node or the address is thrown as the DiscordHeldError
   * it is, which the page routes answer busy (PageRoutes.checkFields). Neither is kept. And it goes through `lookupChannel`, which remembers a 403 or 404 for a
   * minute, whoever asks: an id refused once isn't asked again in that time.
   */
  async pickerThread(guild: string, bot: string, id: string, waiting?: () => void, spend?: () => void): Promise<boolean> {
    const app = (await this.deps.admin.directory.bot(bot))?.app ?? null;
    try {
      return await this.reread(threadKey(app, guild, id), async () => {
        const rest = pickerRest(await this.restOf(app), spend).within({ who: () => `${bot}:page` });
        let channel: { type?: number; guild_id?: string };
        try { channel = await lookupChannel<{ type?: number; guild_id?: string }>(rest, bot, id); }
        catch (error) {
          if (error instanceof DiscordHeldError) throw error;
          if (error instanceof DiscordApiError && [400, 403, 404].includes(error.status)) return false;
          throw channelsError(error, !!app);
        }
        return channel.type !== undefined && THREAD_TYPES.has(channel.type) && channel.guild_id === guild;
      }, waiting);
    } catch (error) {
      // Held by the guard: no answer of Discord's, so not kept (`reread`), and the next asker checks for itself. The
      // bot's own hold is the usual refusal; the node's or the address's goes to the caller as itself (the page routes
      // answer it busy).
      if (error instanceof DiscordHeldError && error.scope === "bot") return false;
      throw error;
    }
  }

  /**
   * Which of `ids` `pickerThread` can answer now without asking Discord: a read of the last PICKER_REREAD_MS, under way
   * or ended (`reread`), or a refusal `lookupChannel` remembers. A page call pays only for the others, as `present`
   * pays only for people it doesn't know.
   */
  async pickerThreadsKnown(guild: string, bot: string, ids: readonly string[]): Promise<Set<string>> {
    const app = (await this.deps.admin.directory.bot(bot))?.app ?? null;
    const { baseUrl } = await this.restOf(app), now = Date.now();
    return new Set(ids.filter(id => (this.pickerReads.get(threadKey(app, guild, id))?.at ?? -Infinity) > now - PICKER_REREAD_MS || lookupRefused(baseUrl, bot, id, now)));
  }

  /**
   * What a page call's picker check reads: the pickers' copy (`labels`, CONFIG_LABELS_MS) when it has every one of `ids`
   * or is under PICKER_REREAD_MS old. Else Discord is asked again, at most once per kind, app and server in
   * PICKER_REREAD_MS whoever asks (`reread`). So ids that aren't there (made up, or another server's) can't make each
   * call read the server. A read that is kept fills the pickers' copy.
   */
  private async pickerList<T extends { id: string }>(kind: "channels" | "roles" | "emojis" | "displayRoles", guild: string, bot: string, ids: readonly string[], read: (app: string | null) => Promise<{ value: T[]; keep: boolean }>, waiting?: () => void): Promise<T[]> {
    const app = (await this.deps.admin.directory.bot(bot))?.app ?? null;
    const key = `${kind}:${app ?? ""}:${guild}`, now = Date.now();
    const kept = this.configLabels.get(key) as { at: number; value: T[] } | undefined;
    if (kept && kept.at > now - CONFIG_LABELS_MS && (kept.at > now - PICKER_REREAD_MS || ids.every(id => kept.value.some(entry => entry.id === id)))) return kept.value;
    return this.reread(key, () => read(app).then(({ value, keep }) => {
      if (!keep) this.configLabels.delete(key);
      else {
        this.configLabels.set(key, { at: Date.now(), value });
        for (const [old, entry] of this.configLabels) if (entry.at <= Date.now() - CONFIG_LABELS_MS) this.configLabels.delete(old);
      }
      return value;
    }), waiting);
  }

  /**
   * A picker check's read of Discord, at most once per `key` in PICKER_REREAD_MS whoever asks: a read under way, or one
   * that ended in that time, answers the others, its failure too. `waiting` runs before a read starts, or while the one
   * that answers is still under way.
   */
  private reread<T>(key: string, read: () => Promise<T>, waiting?: () => void): Promise<T> {
    const now = Date.now();
    const recent = this.pickerReads.get(key);
    if (recent && recent.at > now - PICKER_REREAD_MS) {
      if (recent.pending) waiting?.();
      return recent.value as Promise<T>;
    }
    // Bounded by the reads of the last PICKER_REREAD_MS: one per key.
    for (const [old, entry] of this.pickerReads) if (entry.at <= now - PICKER_REREAD_MS) this.pickerReads.delete(old);
    waiting?.();
    const value = read();
    const entry = { at: now, value, pending: true };
    this.pickerReads.set(key, entry);
    // Each asker is told the failure; kept, it answers the next ones in PICKER_REREAD_MS without an unhandled rejection.
    // A request the guard held (DiscordHeldError) isn't Discord's answer, and may be the first asker's bot's own hold:
    // it isn't kept.
    void value.then(() => { entry.pending = false; }, error => {
      entry.pending = false;
      if (error instanceof DiscordHeldError && this.pickerReads.get(key) === entry) this.pickerReads.delete(key);
    });
    return value;
  }

  /**
   * Search Guild Members needs no GUILD_MEMBERS intent. List Guild Members does. Answers are kept MEMBER_SEARCH_MS per
   * app, server and words (at most MEMBER_SEARCHES of them), so the same search again, by anyone the caller lets in
   * (GuildAccess.members), doesn't ask Discord again. A failure isn't kept.
   */
  async configMembers(guild: string, bot: string, q: string): Promise<ConfigMember[]> {
    const app = (await this.deps.admin.directory.bot(bot))?.app ?? null;
    const key = JSON.stringify([app, guild, q]), now = Date.now();
    for (const [old, entry] of this.memberSearches) if (entry.at <= now - MEMBER_SEARCH_MS) this.memberSearches.delete(old);
    const kept = this.memberSearches.get(key);
    if (kept) return kept.value;
    const value = this.searchMembers(guild, app, q);
    if (this.memberSearches.size >= MEMBER_SEARCHES) this.memberSearches.delete(this.memberSearches.keys().next().value!);
    this.memberSearches.set(key, { at: now, value });
    value.catch(() => { if (this.memberSearches.get(key)?.value === value) this.memberSearches.delete(key); });
    return value;
  }

  private async searchMembers(guild: string, app: string | null, q: string): Promise<ConfigMember[]> {
    const rest = await this.restOf(app);
    type Member = { nick?: string | null; avatar?: string | null; user: { id: string; username: string; global_name?: string | null; avatar?: string | null } };
    let members: Member[];
    try {
      // An id names one member: Get Guild Member, and nobody (not an error) when they are not in the server.
      if (/^\d{17,20}$/.test(q)) {
        try { members = [await rest.get<Member>(`/guilds/${guild}/members/${q}`)]; }
        catch (error) { if (error instanceof DiscordApiError && error.status === 404 && (error.code === 10007 || error.code === 10013)) members = []; else throw error; }
      } else members = await rest.get(`/guilds/${guild}/members/search?${new URLSearchParams({ query: q, limit: "25" })}`);
    } catch (error) { throw channelsError(error, !!app); }
    return members.slice(0, 25).map(member => ({ id: member.user.id, name: member.nick || member.user.global_name || member.user.username,
      username: member.user.username, avatar: member.avatar || member.user.avatar ? discordAvatar(member.user, member, guild) : null }));
  }

  private async labels<T>(kind: "channels" | "roles" | "threads", guild: string, bot: string, fresh: boolean, read: () => Promise<{ value: T[]; keep: boolean }>): Promise<T[]> {
    const app = (await this.deps.admin.directory.bot(bot))?.app ?? "";
    const key = `${kind}:${app}:${guild}`;
    const kept = this.configLabels.get(key);
    if (!fresh && kept && kept.at > Date.now() - CONFIG_LABELS_MS) return kept.value as T[];
    const { value, keep } = await read();
    if (!keep) { this.configLabels.delete(key); return value; }
    this.configLabels.set(key, { at: Date.now(), value });
    // Bounded by what was read in the last CONFIG_LABELS_MS: older copies go when the next is kept.
    for (const [old, entry] of this.configLabels) if (entry.at <= Date.now() - CONFIG_LABELS_MS) this.configLabels.delete(old);
    return value;
  }

  /**
   * Refuse a save of a server's channel and role settings naming an id that isn't one of that server's, the wrong kind,
   * or one the bot can't see (docs/design/bot-config.md, "Guild pickers"). Only ids new to the layer are checked: one
   * already stored stays even when its channel or role has gone since (the form shows it as unavailable). Called
   * before the save's transaction, never under its lock. Discord failing refuses the save (channelsError).
   */
  async checkConfigTargets(bot: string, guild: string, schema: ConfigSchema, values: ConfigPatch["values"], stored: ConfigOverrides, detailed: () => Promise<boolean> = async () => false): Promise<void> {
    // Read fresh (once per kind and save), not from the pickers' copy: a channel deleted a moment ago is never newly chosen.
    let channels: ConfigChannel[] | undefined, roles: ConfigRole[] | undefined;
    for (const [name, value] of Object.entries(values)) {
      const field = Object.hasOwn(schema, name) ? schema[name]! : undefined;
      if (!field || !isPickerField(field) || value === null || configValueProblem(field, value)) continue;
      const kept = stored[name]?.type === field.type ? pickedIds(stored[name]!.value) : [];
      for (const id of pickedIds(value).filter(id => !kept.includes(id))) {
        if (field.type === "channel" || field.type === "channels") {
          channels ??= await this.configChannels(guild, bot, true);
          const found = channels.find(channel => channel.id === id);
          const unknown = () => badRequest(`Configuration ${name}: ${id} isn't a channel of that server the bot can see. Pick one from the list, or let the bot view that channel in Discord`);
          if (!found) throw unknown();
          if (field.channelTypes && !field.channelTypes.includes(found.kind)) {
            // Its name and kind only for someone who may browse that server's channels; to anyone else it's just not one.
            if (!(await detailed())) throw badRequest(`Configuration ${name}: ${id} isn't a ${field.channelTypes.join(" or ")} channel of that server the bot can see`);
            throw badRequest(`Configuration ${name}: #${found.name} is a${found.kind === "announcement" ? "n" : ""} ${found.kind} channel; choose a ${field.channelTypes.join(" or ")} channel`);
          }
        } else {
          roles ??= await this.configRoles(guild, bot, true);
          if (!roles.some(role => role.id === id)) throw badRequest(`Configuration ${name}: ${id} isn't a role of that server that can be chosen (not @everyone, nor a bot's or integration's own role)`);
        }
      }
    }
  }

  /**
   * The test server's channels, roles and people for Preview pickers. Channels and roles include the copied server
   * and what the bot made in its test data. People are the owner (when their id is a Discord one: a password account's,
   * `pw_…`, is not), Alex and Sam. Settings keep their existing checks; page calls check ids against these lists. Which
   * channels the whole server sees is the copied server's (`previewPrivate`); every other test channel is everyone's.
   */
  async previewConfigTargets(user: string, bot: string): Promise<{ channels: ConfigChannel[]; roles: ConfigRole[]; displayRoles: ConfigRole[]; emojis: ConfigEmoji[]; members: ConfigMember[] }> {
    // A shared bot's collaborators set its settings too (src/api/sharing.ts), with its pickers.
    const { previewGeneration } = await this.worked(user, bot);
    const copied = await this.deps.copies?.read(user, bot).catch(() => null);
    const made = await this.made(bot, previewGeneration, copied?.copy ?? undefined);
    const targets = previewTargets(made), hidden = previewPrivate(made.copy);
    const { rows: [person] } = await this.deps.db.query<{ name: string; username: string | null; avatar_url: string | null }>("select name, username, avatar_url from users where id = $1", [user]);
    return {
      channels: targets.channels.filter((channel): channel is typeof channel & { kind: ConfigChannelKind } => (CONFIG_CHANNEL_KINDS as readonly string[]).includes(channel.kind))
        .map(channel => ({ id: channel.id, name: channel.name, kind: channel.kind, category: null, everyoneCanView: !hidden.has(channel.id) })),
      roles: targets.roles.filter(role => !role.managed).map(role => ({ id: role.id, name: role.name, color: role.color ?? 0 })),
      displayRoles: targets.roles.map(role => ({ id: role.id, name: role.name, color: role.color ?? 0 })),
      // The test server has no persisted emojis. RecordingDiscordHost.listEmojis starts empty each run too.
      emojis: [],
      // A picker's people are Discord ids (ConfigMember): an owner without one is still themself in page calls (previewPagePeople).
      members: previewPagePeople({ id: user, name: person?.name ?? "You", username: person?.username, avatarUrl: person?.avatar_url }).filter(person => isSnowflake(person.id)),
    };
  }

  /**
   * Where messages can't reach a bot under its own app though its owner may expect them to (src/discord/reach.ts), for
   * its page: its channels where that app's role lacks View Channel, Send Messages or Read Message History, as Discord
   * says now (`blocked`), and channels of its servers where its owner wrote in the last day though it isn't added there
   * (`unheard`). Nothing for a bot on the camel app, or while its app isn't ready (its page says that instead).
   */
  async reach(user: string, bot: string) {
    const listed = await this.get(user, bot);
    const voice = await this.voiceReach(bot, listed);
    const blocked: Array<{ guildId: string; channelId: string; channelName: string | null; missing: string[] }> = [];
    const unheard: Array<{ guildId: string; channelId: string; channelName: string | null; lastAt: string }> = [];
    if (!listed.app || listed.app.status !== "ready" || !this.deps.admin.apps) return { blocked, unheard, voice };
    const { rows } = await this.deps.db.query(`
      select u.guild, u.channel, u.last_at from bot_unheard_channels u
      where u.bot = $1 and u.last_at > now() - interval '1 day'
        and not exists (select 1 from discord_bindings g where g.bot = u.bot and g.guild = u.guild and (g.all_channels or u.channel = any(g.channels)))
      order by u.last_at desc limit 5`, [bot]);
    let client: AppClient;
    try { client = await this.deps.admin.apps.client(listed.app.id); }
    catch { return { blocked, unheard, voice }; }
    const guilds = new Set([...listed.bindings.map(binding => binding.guildId), ...rows.map(row => row.guild as string)]);
    for (const guild of guilds) {
      let channels: Array<{ id: string; name: string; permission_overwrites?: RawOverwrite[] }> = [];
      try {
        const [roles, member, found] = await Promise.all([
          client.rest.get<RawRole[]>(`/guilds/${guild}/roles`),
          client.rest.get<{ roles: string[] }>(`/guilds/${guild}/members/${client.botUserId}`),
          client.rest.get<typeof channels>(`/guilds/${guild}/channels`),
        ]);
        channels = found;
        for (const binding of listed.bindings.filter(entry => entry.guildId === guild)) {
          // Every channel: where the app's role can't read, Discord sends it nothing, as it chose.
          if (binding.channelId === null) continue;
          // A thread, or a channel since deleted: not one to check here.
          const channel = channels.find(entry => entry.id === binding.channelId);
          if (!channel) {
            // Not listed: deleted, a thread, or (from 2026-11-16, when Discord leaves those out) private to the app.
            if (await hiddenFrom(client.rest, binding.channelId)) blocked.push({ guildId: guild, channelId: binding.channelId, channelName: binding.channelName, missing: missingIn(0n) });
            continue;
          }
          const missing = missingIn(channelPermissions(guild, roles, { id: client.botUserId, roles: member.roles }, channel.permission_overwrites ?? []));
          if (missing.length) blocked.push({ guildId: guild, channelId: channel.id, channelName: channel.name, missing });
        }
      } catch (error) {
        // Not in that server (its page says so), or Discord failed: nothing to say of its channels there.
        console.error(JSON.stringify({ type: "reach_failed", bot, guild, error: error instanceof DiscordApiError ? `${error.status} ${error.code ?? ""}`.trim() : (error as Error).name }));
      }
      for (const row of rows.filter(entry => entry.guild === guild)) {
        unheard.push({ guildId: guild, channelId: row.channel, channelName: channels.find(entry => entry.id === row.channel)?.name ?? null, lastAt: iso(row.last_at) });
      }
    }
    return { blocked, unheard, voice };
  }

  /**
   * For a released bot that listens (or speaks): its servers where its app lacks Connect (or Speak), so it can't join
   * voice there, each with the link that grants it (on the shared app, every camel bot's permissions there: Discord sets
   * its role to what is ticked). A server added before its version asked for them is the usual one.
   */
  private async voiceReach(bot: string, listed: Awaited<ReturnType<Bots["get"]>>) {
    const voice: Array<{ guildId: string; guildName: string | null; missing: string[]; grantUrl: string }> = [];
    if (listed.releasedVersion === null) return voice;
    const { rows: [released] } = await this.deps.db.query("select manifest from bot_versions where bot = $1 and version = $2", [bot, listed.releasedVersion]);
    const manifest = released?.manifest as BotManifest | undefined;
    if (manifest?.listen !== true) return voice;
    let rest = this.deps.rest, app = this.deps.sharedAppId, me: string;
    try {
      if (listed.app) {
        if (listed.app.status !== "ready" || !this.deps.admin.apps) return voice;
        const client = await this.deps.admin.apps.client(listed.app.id);
        rest = client.rest; app = listed.app.id; me = client.botUserId;
      } else me = (await rest.get<{ id: string }>("/users/@me")).id;
    } catch { return voice; }
    if (!app) return voice;
    const guilds = new Map(listed.bindings.map(binding => [binding.guildId, binding.guildName ?? null]));
    for (const [guild, guildName] of guilds) {
      try {
        const [roles, member] = await Promise.all([rest.get<RawRole[]>(`/guilds/${guild}/roles`), rest.get<{ roles: string[] }>(`/guilds/${guild}/members/${me}`)]);
        const missing = voiceMissing(guild, roles, { id: me, roles: member.roles }, manifest);
        if (!missing.length) continue;
        const permissions = listed.app ? botPermissions(manifest) : await this.serverPermissions(guild, bot);
        voice.push({ guildId: guild, guildName, missing, grantUrl: grantUrl(app, guild, permissions) });
      } catch (error) {
        const expectedGone = error instanceof DiscordApiError && (error.status === 403 || error.status === 404);
        const log = expectedGone ? console.warn : console.error;
        log(JSON.stringify({ type: "reach_voice_failed", bot, guild, error: error instanceof DiscordApiError ? `${error.status} ${error.code ?? ""}`.trim() : (error as Error).name }));
      }
    }
    return voice;
  }

  private async channel(guild: string, channel: string, bot: string, listing?: Awaited<ReturnType<Bots["guildChannels"]>>, options: { voice?: boolean } = {}) {
    const { channels, voice, hidden, rest, app } = listing ?? await this.guildChannels(guild, bot);
    const found = channels.find(entry => entry.id === channel) ?? (options.voice ? voice.find(entry => entry.id === channel) : undefined);
    if (found) return found;
    if (hidden.has(channel) || await hiddenFrom(rest, channel)) {
      const named = app ? (await this.deps.db.query("select name from discord_apps where application_id = $1", [app])).rows[0]?.name as string | undefined : undefined;
      throw hiddenChannelError(named ?? null);
    }
    throw badRequest("That channel is not a text channel of that server");
  }

  // Activity.

  /**
   * A page of the bot's events, newest first. `hideIgnored` (?ignored=hide, Activity while its switch is off) leaves out
   * what it ignored (IGNORED_SQL), so a page holds only rows that show, and says whether it left any out of the span it
   * covers (`hidden`: back to its last row, or to the start when it's the last page).
   */
  async events(bot: string, cursor?: string, { hideIgnored = false } = {}) {
    const before = cursor ? cursorOf(cursor) : null;
    const { rows } = await this.deps.db.query(`
      select ${EVENT_COLUMNS} from bot_events e left join bot_channels c on c.channel = e.channel
      where e.bot = $1 and ($2::bigint is null or e.id < $2) and not ($3 and ${IGNORED_SQL("e")}) order by e.id desc limit 51`,
      [bot, before, hideIgnored]);
    const items = rows.slice(0, 50).map(eventView);
    const nextCursor = rows.length > 50 ? items.at(-1)!.id : null;
    if (!hideIgnored) return { items, nextCursor };
    const { rows: [left] } = await this.deps.db.query(`
      select exists (select 1 from bot_events e where e.bot = $1 and ($2::bigint is null or e.id < $2) and ($3::bigint is null or e.id > $3)
        and ${IGNORED_SQL("e")}) as hidden`, [bot, before, nextCursor]);
    return { items, nextCursor, hidden: left.hidden as boolean };
  }

  async logs(bot: string, cursor?: string, limit = 100) {
    const { rows } = await this.deps.db.query(`
      select id, event_id, level, message, at from bot_logs where bot = $1 and ($2::bigint is null or id < $2) order by id desc limit $3`,
      [bot, cursor ? cursorOf(cursor) : null, limit + 1]);
    const items = rows.slice(0, limit).map(row => ({ id: String(row.id), eventId: String(row.event_id), level: row.level, message: row.message, at: iso(row.at) }));
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }

  /** Events and logs after the given ids, oldest first (the live stream's poll). */
  async after(bot: string, eventId: string, logId: string) {
    const events = await this.deps.db.query(`
      select ${EVENT_COLUMNS} from bot_events e left join bot_channels c on c.channel = e.channel where e.bot = $1 and e.id > $2 order by e.id limit 100`, [bot, eventId]);
    const logs = await this.deps.db.query(`select id, event_id, level, message, at from bot_logs where bot = $1 and id > $2 order by id limit 500`, [bot, logId]);
    return {
      events: events.rows.map(eventView),
      logs: logs.rows.map(row => ({ id: String(row.id), eventId: String(row.event_id), level: row.level, message: row.message, at: iso(row.at) })),
    };
  }

  async latestIds(bot: string) {
    const { rows } = await this.deps.db.query(`
      select (select coalesce(max(id), 0) from bot_events where bot = $1) as event, (select coalesce(max(id), 0) from bot_logs where bot = $1) as log`, [bot]);
    return { event: String(rows[0].event), log: String(rows[0].log) };
  }

  exportDatabase(bot: string) { return this.deps.dispatcher.exportDatabase(bot); }

  /** The bot's live data to download: its SQLite file, or with per-server storage a zip of them (exportBotData). */
  async exportData(bot: string) {
    try { return await exportBotData(this.deps.dispatcher, this.deps.db, bot); }
    catch (error) {
      if (error instanceof ExportTooLarge) throw new ApiError(413, "export_too_large", error.message);
      throw error;
    }
  }
}

/** A Discord-side refusal as the API's error: an app's own error, an unusable app, a name or manifest that won't do. */
/**
 * Why Discord didn't list a guild's channels: the app isn't in it (403 Missing Access or 404 Unknown Guild: 409
 * app_not_installed), a rate limit (429), no answer (503), or anything else Discord said (502). `own`: the bot's own app.
 */
/** Discord's channel types a channel setting may offer, as its kinds (CONFIG_CHANNEL_KINDS). */
const PICKER_KINDS: Record<number, ConfigChannelKind> = { 0: "text", 2: "voice", 4: "category", 5: "announcement", 13: "stage", 15: "forum", 16: "media" };
/** How long settings' pickers reuse a server's channel and role names. */
export const CONFIG_LABELS_MS = 30_000;
/** How often a page call's picker check may read one server's channels, or its roles, again for ids its copy lacks (`pickerList`). */
export const PICKER_REREAD_MS = 5_000;
/**
 * The most channel ids one page call may have checked as threads (`pickerThread`): the ids its thread fields name that
 * the server's list lacks, all a Field's `multiple` holds. Each is paid for from the viewer's page budget before any is read.
 */
export const PICKER_THREAD_CHECKS = 25;
/**
 * A picker check's Discord requests: none waits on a rate limit or its turn longer than PICKER_WAIT_MS, and all of one
 * read are done within PICKER_READ_MS (past either: a failure to check, never a pass).
 */
export const PICKER_WAIT_MS = 1_500;
export const PICKER_READ_MS = 3_000;
/** How long, and how many, member searches are kept (`configMembers`). */
export const MEMBER_SEARCH_MS = 10_000;
export const MEMBER_SEARCHES = 1_000;

/** A picker check's client: bounded waits (PICKER_WAIT_MS, PICKER_READ_MS), and `spend` told of each request sent to Discord. */
function pickerRest(rest: DiscordRest, spend?: () => void): DiscordRest {
  const by = Date.now() + PICKER_READ_MS;
  return rest.within({ maxWaitMs: () => PICKER_WAIT_MS, sendBy: () => by, observe: call => { if (call.sentMs > 0) spend?.(); } });
}

/**
 * A listing's channels as a channel setting offers them (`configChannels`), and which of them the whole server sees (a
 * mention's name for plain members): @everyone's own permissions, from the roles the view check read, else read now.
 * When Discord doesn't say, no channel is (everyoneCanView left out). A listing whose view check failed isn't kept.
 */
async function offeredChannels(guild: string, listing: { all: Array<ConfigChannel & { everyone: ReturnType<typeof everyoneOverwrites> }>; roles: RawRole[] | null; rest: DiscordRest; viewChecked: boolean }): Promise<{ value: ConfigChannel[]; keep: boolean }> {
  const roles = listing.roles ?? await listing.rest.get<RawRole[]>(`/guilds/${guild}/roles`).catch(() => null);
  const base = roles?.find(role => role.id === guild);
  const value = listing.all.map(({ everyone, ...channel }): ConfigChannel => {
    const seen = everyoneSees(base, everyone);
    return seen === undefined ? channel : { ...channel, everyoneCanView: seen };
  });
  return { value, keep: listing.viewChecked };
}

/** A server's roles a role setting may offer (`configRoles`), read with `rest`; `own`: the bot's own app's client. */
async function offeredRoles(guild: string, rest: DiscordRest, own: boolean, display = false): Promise<ConfigRole[]> {
  let roles: Array<{ id: string; name: string; color?: number; position?: number; managed?: boolean }>;
  try { roles = await rest.get(`/guilds/${guild}/roles`); }
  catch (error) { throw channelsError(error, own); }
  return roles.filter(role => display || role.id !== guild && !role.managed)
    .sort((a, b) => (b.position ?? 0) - (a.position ?? 0) || a.id.localeCompare(b.id))
    .map(role => ({ id: role.id, name: role.name, color: role.color ?? 0 }));
}

async function offeredEmojis(guild: string, rest: DiscordRest, own: boolean): Promise<ConfigEmoji[]> {
  let emojis: Array<{ id: string; name: string | null; animated?: boolean }>;
  try { emojis = await rest.get(`/guilds/${guild}/emojis`); }
  catch (error) { throw channelsError(error, own); }
  return emojis.flatMap(emoji => emoji.name === null ? [] : [{ id: emoji.id, name: emoji.name, animated: emoji.animated === true }]);
}
export interface ConfigEmoji { id: string; name: string; animated: boolean }
/** A thread check's key in `reread`: its id, app and server. */
const threadKey = (app: string | null, guild: string, id: string) => `thread:${app ?? ""}:${guild}:${id}`;
/** An active thread a page's channel field may offer (`configThreads`), under its parent channel. */
export interface ConfigThread { id: string; name: string; parent: string }
/** Discord's private thread type, among THREAD_TYPES. */
const PRIVATE_THREAD = 12;
interface RawThread { id: string; name: string; type: number; parent_id?: string | null; thread_metadata?: { archived?: boolean } }
export interface ConfigChannel {
  id: string; name: string; kind: ConfigChannelKind; category: string | null;
  /** Internal only: everyone in the server sees it (everyoneSees). Missing when that can't be told: no one does. */
  everyoneCanView?: boolean;
}

/**
 * What @everyone's overwrites make of a channel, as Discord applies them: "allowed" when the channel's own allows View
 * Channel, "denied" when it denies it, or (stricter than Discord, which reads the channel's alone) its category's does and
 * the channel doesn't allow it back, else "base": @everyone's own server permissions decide. Undefined when an
 * overwrite list is missing, or the category wasn't listed or came hidden (`category` null).
 */
export function everyoneOverwrites(guild: string, channel: { permission_overwrites?: RawOverwrite[] }, category?: RawGuildChannel | null): "allowed" | "denied" | "base" | undefined {
  if (!channel.permission_overwrites || category === null || (category && (isObfuscated(category) || !category.permission_overwrites))) return undefined;
  const view = (entry: RawOverwrite | undefined, side: "allow" | "deny") => entry !== undefined && (BigInt(entry[side]) & Permissions.VIEW_CHANNEL) !== 0n;
  const own = channel.permission_overwrites.find(entry => entry.id === guild);
  if (view(own, "allow")) return "allowed";
  if (view(own, "deny") || view(category?.permission_overwrites?.find(entry => entry.id === guild), "deny")) return "denied";
  return "base";
}

/**
 * Whether everyone in the server sees a channel: @everyone's role (`base`, the role whose id is the server's) has
 * Administrator, or View Channel with no @everyone overwrite denying it, or the channel's overwrite allows it. Role and
 * member overwrites don't count: this is the @everyone role's view. Undefined when either is unknown.
 */
export function everyoneSees(base: RawRole | undefined, everyone: ReturnType<typeof everyoneOverwrites>): boolean | undefined {
  if (!base || everyone === undefined) return undefined;
  const permissions = BigInt(base.permissions ?? "0");
  if (permissions & Permissions.ADMINISTRATOR) return true;
  return everyone === "allowed" || everyone === "base" && (permissions & Permissions.VIEW_CHANNEL) !== 0n;
}
export interface ConfigRole { id: string; name: string; color: number }
export interface ConfigMember { id: string; name: string; username: string; avatar: string | null }

/** Refusals are counted by kind and part, never by their words, source, values or paths. */
export async function recordPageRefusals(db: Db, bot: string, problems: readonly { message: string; code?: string; part?: string; prop?: string }[]): Promise<void> {
  await Promise.all(problems.filter(problem => problem.code && problem.part).map(problem => opsEvent(db, "page_refused", bot, {
    code: problem.code ?? "unknown", part: problem.part!, ...(problem.prop ? { prop: problem.prop } : {}),
  })));
}

interface RawGuildChannel {
  id: string;
  name: string;
  type: number;
  position?: number;
  parent_id?: string | null;
  flags?: number;
  permission_overwrites?: RawOverwrite[];
}

/**
 * Which of a guild's text `channels` the app can't view. Until 2026-11-16 Discord lists them over REST with their real
 * overwrites, so they are worked out from those (the app's roles only when some channel denies View Channel); from then
 * on it leaves them out of the list, and none are left to find. A channel sent obfuscated counts too. When the roles
 * can't be read, nothing is left out (as Discord listed them).
 */
async function unviewable(guild: string, rest: DiscordRest, botUserId: string | undefined, channels: RawGuildChannel[]): Promise<{ hidden: Set<string>; unsure: Set<string>; roles: RawRole[] | null }> {
  const hidden = new Set(channels.filter(isObfuscated).map(channel => channel.id));
  const closed = channels.filter(channel => !hidden.has(channel.id) && (channel.permission_overwrites ?? []).some(entry => BigInt(entry.deny) & Permissions.VIEW_CHANNEL));
  if (!closed.length) return { hidden, unsure: new Set(), roles: null };
  try {
    const self = botUserId ?? (await rest.get<{ id: string }>("/users/@me")).id;
    const [roles, member] = await Promise.all([rest.get<RawRole[]>(`/guilds/${guild}/roles`), rest.get<{ roles: string[] }>(`/guilds/${guild}/members/${self}`)]);
    for (const channel of closed) {
      if (!(channelPermissions(guild, roles, { id: self, roles: member.roles }, channel.permission_overwrites ?? []) & Permissions.VIEW_CHANNEL)) hidden.add(channel.id);
    }
    return { hidden, unsure: new Set(), roles };
  } catch (error) {
    console.error(JSON.stringify({ type: "channels_view_check_failed", guild, error: error instanceof DiscordApiError ? `${error.status} ${error.code ?? ""}`.trim() : (error as Error).name }));
    // Installing keeps them (as Discord listed them); settings' pickers and save checks leave them out (`unsure`).
    return { hidden, unsure: new Set(closed.map(channel => channel.id)), roles: null };
  }
}

/** Discord refuses the app this channel because it can't view it (403 Missing Access), as opposed to its being gone. */
export async function hiddenFrom(rest: DiscordRest, channel: string): Promise<boolean> {
  try { await rest.get(`/channels/${channel}`); return false; }
  catch (error) { return error instanceof DiscordApiError && error.status === 403 && (error.code === 50001 || error.code === undefined); }
}

/** Adding a bot to a private channel its app can't view: what to change in Discord. */
export function hiddenChannelError(appName: string | null): ApiError {
  const who = appName ?? "the camel bots app";
  return new ApiError(400, "channel_hidden",
    `${who} can't see that channel: it's private. In Discord, open the channel's settings, then Permissions, add ${who} and allow View Channel (and Send Messages), then add it again.`);
}

export function channelsError(error: unknown, own: boolean): ApiError {
  if (error instanceof DiscordApiError && (error.status === 404 || (error.status === 403 && (error.code === 50001 || error.code === undefined)))) {
    return new ApiError(409, "app_not_installed", own ? "The bot's Discord app is not in that server: add it first" : "camel bots is not in that server anymore: install it again");
  }
  if (error instanceof RateLimitedError) return new ApiError(429, "rate_limited", discordMessage(error));
  if (error instanceof DiscordApiError) return new ApiError(502, "discord_error", `Discord said: ${discordMessage(error).replace(/\.$/, "")}`);
  if (error instanceof DiscordTimeoutError) return new ApiError(503, "discord_unavailable", discordMessage(error));
  return new ApiError(503, "discord_unavailable", "Couldn't reach Discord; try again");
}

export function conflictError(error: unknown) {
  if (error instanceof AppError) return new ApiError(error.status, error.code, error.message);
  if (error instanceof AppUnavailable) return new ApiError(409, "app_unavailable", "That Discord application needs a new bot token first");
  return error instanceof BindingConflict || error instanceof ManifestError ? new ApiError(409, "conflict", error.message) : error;
}

/**
 * As `conflictError`, and what a move or a create under an app says when Discord (or a step after a move) failed:
 * Discord's own answer, a rate limit, a timeout, or the commands' problem, and never internal text (that is logged). A
 * move that stands with a sync after it failed is never reported as nothing having happened: its message says the bot
 * moved, and whether moving it there again retries.
 */
export function refusalError(error: unknown, bot: string) {
  const discord = (cause: unknown) => cause instanceof DiscordApiError || cause instanceof RateLimitedError;
  // Discord's own answer is quoted; a rate limit or no answer says so itself ("Discord is rate limiting…").
  const why = (cause: unknown) => cause instanceof DiscordApiError ? `Discord said: ${discordMessage(cause).replace(/\.$/, "")}`
    : cause instanceof RateLimitedError ? discordMessage(cause)
    : cause instanceof DiscordTimeoutError ? "Discord didn't answer in time" : "Something went wrong on our side";
  if (error instanceof MoveIncomplete) {
    // What failed, when it is ours to look into (the person is told only that something went wrong).
    if (!discord(error.cause) && !(error.cause instanceof DiscordTimeoutError) && !(error.cause instanceof ManifestError)) {
      console.error(JSON.stringify({ type: "move_sync_failed", bot, step: error.step, error: error.cause instanceof Error ? `${error.cause.name}: ${error.cause.message}` : String(error.cause) }));
    }
    const moved = {
      servers: "The bot moved, but its commands in its servers couldn't be updated",
      app: "The bot moved, but its Discord app didn't take its commands",
      "old app": "The bot moved, with its commands where it is now, but its old Discord app's commands couldn't be removed (they reach no bot)",
    }[error.step];
    // Its commands themselves (its released manifest) are what its app can't take: moving it again won't help.
    if (error.cause instanceof ManifestError) return new ApiError(422, "manifest_invalid", `${moved}: ${error.cause.message}`);
    return new ApiError(502, "discord", `${moved}. ${why(error.cause)}.${error.step === "old app" ? "" : " Move it there again to retry."}`);
  }
  if (discord(error) || error instanceof DiscordTimeoutError) {
    // "Discord" once: its answer ("Discord said: …"), or what happened, with when to try again.
    const said = error instanceof DiscordApiError ? why(error) : discordMessage(error);
    return new ApiError(502, "discord", `The bot's commands couldn't be set up. ${said}.`);
  }
  return conflictError(error);
}

/** The storage id of a bot's preview database, never its live one's: generated bot ids have no "--". */
export const previewStore = (bot: string, generation: number) => `${bot}--preview-${generation}`;

/**
 * Whether a bot event (bot_events `e`) is one its bot ran on and ignored: a message, reaction, member join or leave, or
 * schedule for which it did nothing, seen or not (bot_events.acted false, and worked false or not recorded). What the
 * team's usage figures call heard (src/ops/queries.ts USAGE_SQL, the one definition). Never a command, button or form, the bot's AI at work (its
 * agent's turns and tool calls), a failure, or an event recorded before what bots did was (migrations/063): Activity
 * always shows those.
 */
const IGNORED_SQL = (e: string) => `(${USAGE_SQL(e)} = 'heard')`;

/**
 * Whether a bot event is a use, for its owner's page: what moves "Last used" (the bot's lastActivityAt), what its
 * "Last 24 hours" card counts (usesLast24h) and an event's `used`, the one rule all three read. What the team's figures
 * call used; quiet work, which people don't see but is use all the same (it saved data, called an outside service or
 * used AI without posting: bot_events.worked); or untracked (from before acted was, counted as it always was), as
 * USAGE_SQL says. Not its AI's turns and tool calls ('ai'): the command or message that started the turn counted
 * already, so one question counts once. Of
 * failures, only a command or interaction (someone chose to use the bot), or one from before acted was; a message,
 * reaction, member join or leave, or schedule that failed isn't, so a bot that crashes on every message doesn't look used.
 */
const LAST_USED_SQL = (e: string) => `(${USAGE_SQL(e)} in ('used', 'quiet', 'untracked')
  or (not ${e}.ok and (${e}.kind in ('command', 'interaction') or (${e}.acted is null and ${e}.kind not in ('agent', 'tool')))))`;

const EVENT_COLUMNS = `e.id, e.version, e.kind, e.ok, e.reason, e.error, e.wall_ms, e.cpu_ms, e.at, e.name, e.user_id, e.user_name, c.name as channel_name,
  ${IGNORED_SQL("e")} as ignored, ${LAST_USED_SQL("e")} as used`;

/** An event as the API shows it: what it was for (a command's name, a component's customId), who did it, and where. */
function eventView(row: Record<string, any>) {
  return {
    id: String(row.id), version: row.version, kind: row.kind, ok: row.ok, reason: row.reason, error: row.error, wallMs: row.wall_ms, cpuMs: row.cpu_ms, at: iso(row.at),
    name: row.name, user: row.user_id ? { id: row.user_id, name: row.user_name } : null, channelName: row.channel_name ?? null, ignored: row.ignored === true,
    used: row.used === true,
  };
}

const cursorOf = (cursor: string) => {
  if (!/^\d{1,19}$/.test(cursor)) throw badRequest("Invalid cursor");
  return cursor;
};

const labelTaken = (label: string, version?: number) => new ApiError(409, "label_taken", `${version ? `Version ${version}` : "Another version"} of this bot is labelled ${label} already: pick another label, or take it off that version first`);

/** A plan limit's refusal (TierGates): to the owner, or to an editor of a bot at its owner's limit. */
function planRefusal(error: unknown): boolean {
  return error instanceof TierLimitError || (error instanceof ApiError && error.code === "bot_at_limit");
}

/** A write that sets a label: one taken meanwhile (the unique index) is 409 label_taken. */
async function labelled<T>(label: string | null, write: () => Promise<T>): Promise<T> {
  try { return await write(); }
  catch (error) {
    if (label !== null && (error as { code?: string; constraint?: string }).code === "23505" && (error as { constraint?: string }).constraint === "bot_versions_label") throw labelTaken(label);
    throw error;
  }
}

function versionView(row: { version: number; label: string | null; created_at: Date; manifest: BotManifest; released: boolean; rolled_back_from: number | null; released_by: string | null; released_by_name: string | null; has_sources: boolean; released_via?: string | null }) {
  return {
    version: row.version, label: row.label, createdAt: iso(row.created_at), released: row.released,
    releasedBy: row.released_by ? { id: row.released_by, name: row.released_by_name ?? "" } : null,
    ...(row.released_via ? { via: row.released_via } : {}),
    hasSources: row.has_sources, rolledBackFrom: row.rolled_back_from,
    manifest: { commands: (row.manifest.commands ?? []).map(command => commandPath(command)), schedules: (row.manifest.schedules ?? []).map(schedule => schedule.name) },
  };
}
