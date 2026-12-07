import { announcementRunning } from "@shared/announcements";
import { FREE_TIER } from "@shared/free-tier";
import { configValueProblem, configValuesTooLarge, isPickerField, isServerField, layerValueProblem, pickedIds, resolveConfigLayers, sameConfigValue, type ConfigOverrides, type ConfigPatch, type ConfigSchema, type BotConfigView, type TestSetting } from "@shared/bot-config";
import { mockEditorSecrets, mockSharing, mockSharingOf } from "./sharing";
import { mockPublicLinks } from "./public-links";
import { mockHistory } from "./history";
import { TEMPLATE_STARTS, templateStartBlock } from "@shared/template-starts";
import { startAddOnIds } from "@shared/create-flow-steps";
import { mockCreatorMe, mockCreatorCodeCheck, mockApplyCreator, mockAddCreatorVideo, mockWithdrawCreator, mockOpsCreator } from "./creators";
import { mockRewards, mockRedeemCode } from "./rewards";
import { mockCredits } from "./credits";
import { mockBuilderBudget, mockCreditsToday } from "./usage";
import { mockReferrals, mockReferralInvite, mockReferralsMode } from "./referrals";
import { knownNameRefusal, newNameRefusal } from "@shared/known-names";
import { labelProblem } from "@shared/version-label";
import { wasIgnored } from "@/lib/activity";
import { ALL_CHANNELS } from "@/lib/binding";
import { PICTURE_COLORS } from "@/lib/create-flow";
import { nameFromApp, suggestIdentity, uniqueName } from "@/lib/naming";
import { TERMS_VERSION } from "@/lib/legal";
import { signInReturn, signInUrl } from "@/lib/sign-in";
import type { Api, BuilderChat } from "../contract";
import { ApiError, CAMEL_BOT, type Activity, type Bot, type BotChanges, type ConfigChannel, type ConfigRole, type ServerIdentity, type ServerProfile, type CheckResult, type EventOutcome, type LiveMessage, type LogLine, type PreviewAction, type PreviewRequest, type PreviewRun, type Version } from "../types";
import { appInServer, mockApps, mockInstallApp } from "./apps";
import { mockSetMadeWith, mockPurchaseArrives } from "./made-with";
import { CREDIT_OFFERS } from "@shared/paywall";
import { answerActivitySetup, answerTokenRequest, failNextAnswers, failNextSends, mockBuilderState, mockUserBuilder, tokenWaiting, waitInDm } from "./user-builder";
import { COMMANDS, MODALS, runInteraction, type RunContext } from "./commands";
import { mockHelp, mockMe, mockMeResponse } from "./help";
import { mockOps, onTeam } from "./ops";
import { mockRuns, snowflake } from "./preview";
import { MOCK_MEDIA, mockMediaReplies } from "./media";
import { mockServerCopy } from "./server-copy";
import { teamMessageBlock } from "@/lib/preview-news";
import { aboutMeFits, aboutMeTooLong, ownAboutMe } from "@shared/made-with";
import { BOT_VOICES, VOICE_LIST, botVoice } from "@shared/voices";
import { safetyLimitsChanged, safetyLimitsProblem } from "@shared/safety-limits";
import { kitPages, mockPages, mockPagesReady, setActivityExamplePages } from "./pages";
import { kit5Pictures } from "./pages-kit5";
import { replayServer, searchReplayPeople, type ReplayServer } from "./pages-replay";
import { KIT3_PEOPLE, kit3Channels, kit3Roles, searchKit3People, setKit3Lists } from "./pages-kit3-forms";
import { kit4Emojis, kit4Roles, setKit4Roles } from "./pages-kit4-forms";
import type { PageScope } from "../pages";
import { mockActivity } from "./activity";

type ConfigState = Pick<BotConfigView, "schema" | "revision" | "schemaVersion"> & { overrides: ConfigOverrides };
const configViews = new Map<string, ConfigState>();
const configGenerations = new Map<string, number>();
const exampleConfig: ConfigSchema = {
  enabled: { type: "boolean", scope: "guild", label: "Enabled", default: true },
  greeting: { type: "text", scope: "guild", label: "Greeting", default: "Hello!", multiline: true, group: "Messages", showIf: { key: "enabled", equals: true } },
  tone: { type: "select", scope: "guild", label: "Tone", default: "friendly", group: "Messages", choices: [{ label: "Friendly", value: "friendly" }, { label: "Formal", value: "formal" }] },
  cooldown: { type: "number", scope: "guild", label: "Cooldown (seconds)", default: 30, min: 0, max: 3600 },
  ownerNote: { type: "text", scope: "bot", label: "Owner note", default: "", description: "A bot-wide note, shared by all servers and DMs." },
  announceChannel: { type: "channel", label: "Announcement channel", default: "", channelTypes: ["text", "announcement"], group: "Server", empty: "The channel the command ran in" },
  watchedChannels: { type: "channels", label: "Watched channels", default: [], group: "Server" },
  helperRole: { type: "role", label: "Helper role", default: "", group: "Server" },
  pingRoles: { type: "roles", label: "Roles to ping", default: [], group: "Server", max: 3 },
  reminderEvery: { type: "duration", label: "Reminder every", default: 3_600_000, min: 60_000, max: 7 * 86_400_000, group: "Server" },
  zone: { type: "timezone", label: "Time zone", default: "UTC", group: "Server" },
};
/** Each server's roles, as the bot's app sees them (@everyone and bots' own roles already left out). */
const MOCK_ROLES: Record<string, ConfigRole[]> = {
  "900000000000000001": [{ id: "915000000000000001", name: "Mods", color: 0x3498db }, { id: "915000000000000002", name: "Regulars", color: 0x2ecc71 }, { id: "915000000000000003", name: "Members", color: 0 }],
  "900000000000000002": [{ id: "925000000000000001", name: "Game Master", color: 0x9b59b6 }, { id: "925000000000000002", name: "Players", color: 0 }],
};
/** Each server's channels for a channel setting: CHANNELS' text ones, and a voice channel and a forum here and there. */
const MOCK_OTHER_CHANNELS: Record<string, ConfigChannel[]> = {
  "900000000000000001": [{ id: "910000000000000011", name: "Lounge", kind: "voice", category: null }, { id: "910000000000000012", name: "ideas", kind: "forum", category: null }],
};
const configChannelsOf = (guildId: string): ConfigChannel[] => [
  ...(CHANNELS[guildId] ?? []).map((channel) => ({ ...channel, kind: channel.name === "announcements" ? "announcement" as const : "text" as const })),
  ...(MOCK_OTHER_CHANNELS[guildId] ?? []),
];
/** The test server's channels and roles for the preview's pickers, and its people (kit 3's member field). */
const previewTargets = () => ({
  channels: [{ id: "100000000000000001", name: "try", kind: "text" as const, category: null }, { id: "100000000000000002", name: "general", kind: "text" as const, category: null },
    { id: "100000000000000003", name: "lounge", kind: "voice" as const, category: null }, { id: "100000000000000004", name: "games", kind: "voice" as const, category: null },
    ...kit3Channels("1000000000000000")],
  roles: [{ id: "100000000000000011", name: "Moderator", color: 0x3498db }, { id: "100000000000000012", name: "Member", color: 0 }, ...kit3Roles("1000000000000009"), ...kit4Roles()],
  members: KIT3_PEOPLE.map((member) => ({ ...member })),
  // Kit 4's emoji field: the test server's own emojis.
  emojis: kit4Emojis(),
});
// Kit 4's pages check a reaction role's pick against the same roles.
setKit4Roles((scope) => scope.preview ? previewTargets().roles : [...(MOCK_ROLES[scope.guild ?? ""] ?? []), ...kit3Roles((scope.guild ?? "").slice(0, 15) + "9"), ...kit4Roles()]);
// Kit 3's page checks a call's picks against these, as the server does.
setKit3Lists((scope) => scope.preview ? previewTargets()
  : { channels: [...configChannelsOf(scope.guild ?? ""), ...kit3Channels((scope.guild ?? "").slice(0, 16))], roles: [...(MOCK_ROLES[scope.guild ?? ""] ?? []), ...kit3Roles((scope.guild ?? "").slice(0, 15) + "9")], members: KIT3_PEOPLE });
/** A recorded page's server (`?mockPages=replay-<name>`, pages-replay.ts): the pickers of its bot answer with its channels, roles, people and emojis. */
async function recorded(botId: string): Promise<ReplayServer | undefined> {
  if (botId !== "bot_mochi" && botId !== "b00000000000000aa") return undefined;
  await mockPagesReady();
  return replayServer(kitPages());
}
/** `?mockPickers=outside|down` (this page load): the person isn't in the server (403 not_in_server), or Discord can't say (503). */
const pickersMode = new URLSearchParams(window.location.search).get("mockPickers");
function pickerAccess(guildId: string, botId: string) {
  configView(botId, false, guildId);
  if (pickersMode === "outside") throw new ApiError(403, "not_in_server", "Join that server in Discord to browse its channels and roles. You can still paste an id; it's checked when you save.");
  if (pickersMode === "down") throw new ApiError(503, "discord_unavailable", "Couldn't reach Discord; try again");
}
/** As the server's save-time check (Bots.checkConfigTargets): new ids must be that server's, of the kinds the setting takes. */
function checkTargets(schema: ConfigSchema, guildId: string, values: ConfigPatch["values"], stored: ConfigOverrides) {
  for (const [name, value] of Object.entries(values)) {
    const field = schema[name];
    if (!field || !isPickerField(field) || value === null || configValueProblem(field, value)) continue;
    const kept = stored[name]?.type === field.type ? pickedIds(stored[name]!.value) : [];
    for (const id of pickedIds(value).filter((id) => !kept.includes(id))) {
      if (field.type === "channel" || field.type === "channels") {
        const found = configChannelsOf(guildId).find((channel) => channel.id === id);
        if (!found) throw new ApiError(400, "invalid_request", `Configuration ${name}: ${id} isn't a channel of that server the bot can see. Pick one from the list, or let the bot view that channel in Discord`);
        if (field.channelTypes && !field.channelTypes.includes(found.kind)) throw new ApiError(400, "invalid_request", `Configuration ${name}: #${found.name} is a ${found.kind} channel; choose a ${field.channelTypes.join(" or ")} channel`);
      } else if (!(MOCK_ROLES[guildId] ?? []).some((role) => role.id === id)) {
        throw new ApiError(400, "invalid_request", `Configuration ${name}: ${id} isn't a role of that server that can be chosen (not @everyone, nor a bot's or integration's own role)`);
      }
    }
  }
}

/** Half a second of a soft tone at `hz`, as a WAV (24 kHz mono 16-bit, as camelRun's previews are). */
function chime(hz: number): Blob {
  const rate = 24_000, samples = rate / 2;
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const text = (at: number, value: string) => [...value].forEach((char, index) => view.setUint8(at + index, char.charCodeAt(0)));
  text(0, "RIFF"); view.setUint32(4, 36 + samples * 2, true); text(8, "WAVE"); text(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, samples * 2, true);
  for (let index = 0; index < samples; index++) {
    const fade = Math.min(1, index / 600, (samples - index) / 2_400);
    view.setInt16(44 + index * 2, Math.round(Math.sin((2 * Math.PI * hz * index) / rate) * 6_000 * fade), true);
  }
  return new Blob([view.buffer], { type: "audio/wav" });
}
import { BOOK_CLUB, botView, camelIn, CHANNELS, countCall, fast, fitsRequest, GUILDS, kindOf, load, ME, type MockBot, type MockVersion, OTHER_BOTS, save, sourceFor } from "./db";

/** The API, imitated in the browser with realistic latency. `?mock=new|empty|seeded|needs-token|problems` picks a starting state. */

const state = load();
setActivityExamplePages(state.bots.some(entry => entry.bot.id === "bot_juniper" && entry.bot.app?.activity));
const seenSoon = new URLSearchParams(window.location.search).get("mockActivitySeen") === "soon";
/** Stand in for a successful launch three seconds after the owner starts watching step 4. */
export function openMockActivity(id: string) {
  if (!seenSoon) return;
  window.setTimeout(() => {
    const activity = state.bots.find(entry => entry.bot.id === id)?.bot.app?.activity;
    if (activity) { activity.seen = true; save(state); answerActivitySetup(id); }
  }, 3000);
}

// `?mockSignedOut`: this page starts signed out, whatever the scenario (a public bot's dashboard asks to sign in).
if (new URLSearchParams(window.location.search).has("mockSignedOut")) {
  state.signedIn = false;
  save(state);
}
const pageViewerMode = new URLSearchParams(window.location.search).get("mockPageViewer");
for (const id of state.dmTokenRequests ?? []) waitInDm(id);
/** Ideas from links (`/new?idea=<id>`): the server's bot_ideas. `mockIdea` adds one. */
const ideas = new Map<string, { prompt: string; botId: string | null }>();
export function mockIdea(prompt: string): string {
  const id = `idea_${ideas.size + 1}`;
  ideas.set(id, { prompt, botId: null });
  return id;
}
// `?mockIdea=<idea>`: an idea's link the server kept at sign-in, as `idea_link` (open `/new?idea=idea_link`), for this
// page load.
const linkIdea = new URLSearchParams(window.location.search).get("mockIdea");
if (linkIdea) ideas.set("idea_link", { prompt: linkIdea, botId: null });
// `/new?start=template_link&mockTemplate=dnd&mock=empty&fast`: the Quick-Start screen without a server.
// `/?mockTemplateCard=voice&mock=empty&fast`: pre-seeds the created bot + pending TemplateStartCard directly in chat.
const templateParams = new URLSearchParams(window.location.search), templateSlug = templateParams.get("mockTemplate");
if (templateSlug && Object.hasOwn(TEMPLATE_STARTS, templateSlug)) {
  state.templateStarts ??= [];
  const picks = startAddOnIds(templateParams.get("add"));
  const existing = state.templateStarts.find(start => start.id === "template_link");
  if (!existing) {
    state.templateStarts.push({ id: "template_link", slug: templateSlug, picks, bot: null, picked: false });
    save(state);
  } else if (!existing.bot) {
    existing.slug = templateSlug;
    existing.picks = picks;
    save(state);
  }
}
const templateCardSlug = templateParams.get("mockTemplateCard");
if (templateCardSlug && Object.hasOwn(TEMPLATE_STARTS, templateCardSlug)) {
  state.templateStarts ??= [];
  if (!state.templateStarts.some(start => start.id === "template_card" && start.slug === templateCardSlug && start.bot)) {
    const entry = TEMPLATE_STARTS[templateCardSlug];
    const id = `bot_tpl_${templateCardSlug}`;
    const name = entry.name ?? templateCardSlug;
    const emoji = entry.emoji ?? "🤖";
    const now = Date.now();
    if (!state.bots.some(item => item.bot.id === id)) {
      state.bots.unshift({
        bot: {
          id, name, description: entry.seed.slice(0, 100), avatarEmoji: emoji, avatarColor: PICTURE_COLORS[emoji] ?? "#5865f2", picture: null,
          status: "draft", releasedVersion: null, bindings: [], updatedAt: now, draftChanged: true, lastActivityAt: null, app: null,
        },
        kind: kindOf(entry.seed), commands: entry.demo?.kind === "command" ? [entry.demo.command] : [],
        files: sourceFor(name, entry.demo?.kind === "command" ? [entry.demo.command] : []),
        nextSteps: { needsChannel: templateCardSlug !== "voice", voice: null },
        versions: [], testData: {}, events: [], logs: [], turns: [],
      });
    }
    state.templateStarts.push({ id: "template_card", slug: templateCardSlug, picks: startAddOnIds(templateParams.get("add")), bot: id, picked: false });
    state.openBot = id;
    save(state);
  }
}
/**
 * `?mockBots=slow|fail` (this page load): your bots' list takes a few seconds, or fails, as a slow or broken server's
 * would. Failing, it works again once sessionStorage has `camel-bots:mock:bots-back` (a test's way of fixing the
 * server, to try again).
 */
const botsMode = new URLSearchParams(window.location.search).get("mockBots");
const botsBack = () => {
  try {
    return window.sessionStorage.getItem("camel-bots:mock:bots-back") === "1";
  } catch {
    return false;
  }
};
/**
 * `?mockAnswer=fail` (this page load): the next answer to camel-builder doesn't go through, as a dropped one wouldn't;
 * `fail2`, the next two (a token card's: the server's answer, then the page's).
 */
const failing = /^fail(\d*)$/.exec(new URLSearchParams(window.location.search).get("mockAnswer") ?? "");
if (failing) failNextAnswers(Number(failing[1] || 1));
/** `?mockSend=fail` (this page load): the next message to camel-builder never starts, as when the app can't be reached. */
if (new URLSearchParams(window.location.search).get("mockSend") === "fail") failNextSends(1);
/**
 * `?mockChannels=gone|limited|empty` (this page load): a server's channels don't load the first time, because the app
 * was kicked from it (it shows Install again) or Discord rate limited it, or the server has no text channels.
 */
let channelsMode = new URLSearchParams(window.location.search).get("mockChannels");
const latency = () => new Promise((resolve) => setTimeout(resolve, fast() ? 30 : 180 + Math.random() * 220));
const clone = <T>(value: T): T => structuredClone(value);

/**
 * Who set a secret: as recorded, else whoever owned the bot before any transfer (Rowan, the mock's own account; when
 * you're Sam, receiving it, Rowan still).
 */
/** The mock's people by id, for who set a secret. */
const MOCK_NAMES: Record<string, string> = { "200000000000000001": "Rowan", "200000000000000002": "Sam", "200000000000000003": "Leo", "200000000000000004": "Mia" };
function secretSetter(id: string, name: string) {
  return find(id).secretSetBy?.[name] ?? "200000000000000001";
}

function find(id: string): MockBot {
  const entry = state.bots.find((candidate) => candidate.bot.id === id);
  if (!entry) throw new ApiError(404, "not_found", "That bot doesn't exist anymore.");
  return entry;
}

/** The mock enforces the same installed-server and management boundary as the page routes. */
function pageViewer(id: string, scope: PageScope): "owner" | "guildAdmin" | "member" {
  // As the server does: `as` is for the owner's preview alone, where it only narrows what they see.
  if (scope.as && !scope.preview) throw new ApiError(400, "invalid_request", "as only works with preview=true");
  if (scope.preview) {
    // As the server does: a preview is its test server's. No server asks for that one, and any other is refused.
    const testServer = mockServerCopy.view(state, find(id)).copying?.guild ?? "100000000000000000";
    if (scope.guild !== null && !/^\d{15,21}$/.test(scope.guild)) throw new ApiError(400, "invalid_request", "Choose a valid server for these settings");
    if (scope.guild !== null && scope.guild !== testServer) throw new ApiError(404, "not_found", "The bot is not installed in that server");
    return scope.as === "admin" ? "guildAdmin" : scope.as === "member" ? "member" : "owner";
  }
  const guild = scope.guild;
  const own = state.bots.find(entry => entry.bot.id === id);
  if (own) {
    const here = own.bot.bindings.filter(binding => binding.guildId === guild);
    if (!here.length) throw new ApiError(404, "not_found", "This bot is not in that server");
    // As the server does (GuildAccess.pageRights): in a server someone else added it to, its owner is anyone.
    if (here.some(binding => binding.other)) throw new ApiError(403, "page_forbidden", "You no longer have access");
    return "owner";
  }
  if (!guild || !OTHER_BOTS[guild]?.some(bot => bot.id === id)) throw new ApiError(404, "not_found", "This bot is not in that server");
  if (!GUILDS.some(server => server.id === guild && server.canManage) || pageViewerMode === "member")
    throw new ApiError(403, "not_a_manager", "You need Manage Server or Administrator in that server");
  return "guildAdmin";
}

const configKey = (id: string, preview: boolean, guild: string | null = null) => `${id}:${preview}:${guild ?? "defaults"}`;
function configRow(id: string, preview: boolean, guild: string | null = null): ConfigState {
  const key = configKey(id, preview, guild);
  let row = configViews.get(key);
  // A bot with settings of its own keeps them through a reload.
  const kept = state.bots.find(entry => entry.bot.id === id)?.config?.rows?.[key];
  if (!row && kept) {
    row = structuredClone(kept) as ConfigState;
    configViews.set(key, row);
  }
  if (!row) {
    const own = state.bots.find(entry => entry.bot.id === id)?.config;
    const schema = own?.schema ?? (id === "bot_mochi" || id === "b00000000000000aa" ? exampleConfig : {});
    // Its test values, saved bot-wide while testing it (`?mock=first-publish`).
    const test = preview && guild === null ? Object.entries(own?.test ?? {}).filter(([name]) => Object.hasOwn(schema, name)) : [];
    const overrides: ConfigOverrides = Object.fromEntries(test.map(([name, value]) => [name, { type: schema[name]!.type, value }]));
    row = { schema, overrides, revision: test.length ? 1 : 0, schemaVersion: preview ? `preview:${configGenerations.get(id) ?? 0}` : "1" };
    configViews.set(key, row);
  }
  return row;
}
/**
 * Its bot-wide test settings that differ from the live bot's (src/app/bot-config.ts, the server's offer): saved while
 * testing, valid, not a channel or role (those have no bot-wide value), and not what the live bot resolves already; in
 * the settings' order. The mock's schema is the same for every version.
 */
function testSettingsOf(id: string): TestSetting[] {
  // Under the saved code's settings: the live bot's values there, its defaults where it has none (a live version with
  // no settings has none at all).
  const test = configView(id, true), live = resolveConfigLayers(test.schema, configRow(id, false).overrides).values;
  return Object.entries(test.schema).flatMap(([key, field]) => !isPickerField(field) && Object.hasOwn(test.overrides, key) && !test.resetKeys.includes(key)
    && !sameConfigValue(test.values[key], live[key]) ? [{ key, field, value: test.values[key]!, live: live[key]! }] : []);
}
/** Whether its live version has settings (`?mock=first-settings`: published before it had any). */
const liveHasSettings = (id: string) => !state.bots.find(entry => entry.bot.id === id)?.config?.liveSchemaless;
function configView(id: string, preview: boolean, guild: string | null = null): BotConfigView {
  const entry = state.bots.find(entry => entry.bot.id === id);
  if (!entry) pageViewer(id, { guild, preview });
  const copy = preview ? mockServerCopy.view(state, entry!).copying : null;
  const guilds = preview
    ? [{ id: copy?.guild ?? "100000000000000000", name: copy?.name ?? "Test server" }]
    : entry ? [...new Map(entry.bot.bindings.filter(binding => entry.bot.app ? appInServer(entry.bot.app.id, binding.guildId) : camelIn(state, binding.guildId))
      .map(binding => [binding.guildId, { id: binding.guildId, name: binding.guildName }])).values()].sort((a, b) => a.name.localeCompare(b.name)) : [{ id: guild!, name: GUILDS.find(server => server.id === guild)?.name ?? guild! }];
  if (guild !== null && !/^\d{15,21}$/.test(guild)) throw new ApiError(400, "invalid_request", "Choose a valid server for these settings");
  if (guild !== null && !guilds.some(server => server.id === guild)) throw new ApiError(404, "not_found", "This bot is not in that server");
  const base = configRow(id, preview), selected = guild === null ? base : configRow(id, preview, guild);
  // A live version with no settings: its view has none, whatever its saved code declares.
  const declared = !preview && !liveHasSettings(id) ? {} : base.schema;
  const schema = guild === null ? declared : Object.fromEntries(Object.entries(declared).filter(([, field]) => isServerField(field)));
  const resolved = resolveConfigLayers(base.schema, base.overrides, guild === null ? undefined : selected.overrides);
  const project = <T,>(values: Record<string, T>) => Object.fromEntries(Object.entries(values).filter(([name]) => Object.hasOwn(schema, name)));
  return structuredClone({
    schema, values: project(resolved.values), overrides: project(resolved.overrides), inheritedValues: project(resolved.inheritedValues), sources: project(resolved.sources),
    resetKeys: resolved.resetKeys.filter(name => Object.hasOwn(schema, name)), revision: selected.revision, schemaVersion: base.schemaVersion,
    guild, guilds, baseRevision: base.revision, overflowingGuilds: [],
  });
}
/** Its hello, as the server makes it from its live commands (src/api/first-users.ts helloText). */
function mockHello(entry: MockBot): string {
  const live = entry.versions.find((version) => version.version === entry.bot.releasedVersion)?.commands ?? entry.commands;
  const shown = live.slice(0, 3);
  if (!shown.length) return `Hi, I'm ${entry.bot.name}, the new bot here.`;
  return [
    `Hi, I'm ${entry.bot.name}. Here's what I can do:`,
    ...shown.map((name) => `- /${entry.bot.name} ${name}${COMMANDS[name] ? ` · ${COMMANDS[name].spec.description}` : ""}`),
    ...(live.length > shown.length ? [`Type /${entry.bot.name} to see the rest.`] : []),
  ].join("\n");
}
function touch(entry: MockBot) {
  entry.bot.updatedAt = Date.now();
  const live = entry.versions.find((version) => version.version === entry.bot.releasedVersion);
  entry.bot.draftChanged = !!live && live.commands.join() !== entry.commands.join();
  save(state);
}
/** As the server says it: paused by its owner, draft until released, error when its latest event failed, else live. */
function statusOf(entry: MockBot): Bot["status"] {
  if (entry.bot.status === "paused") return "paused";
  if (entry.bot.releasedVersion === null) return "draft";
  return entry.events[0]?.ok === false ? "error" : "live";
}
function versionView(entry: MockBot, version: MockVersion): Version {
  return {
    version: version.version, label: version.label ?? null, createdAt: version.createdAt, released: version.version === entry.bot.releasedVersion, manifest: { commands: [...version.commands], schedules: [] },
    releasedBy: version.files ? { id: ME.id, name: ME.name } : null, hasSources: !!version.files, rolledBackFrom: version.rolledBackFrom ?? null,
  };
}
/** As the server's: a bad label is 400, one another version has (ignoring case) 409 label_taken. */
function checkLabel(entry: MockBot, label: string, version?: number) {
  const problem = labelProblem(label);
  if (problem) throw new ApiError(400, "invalid_request", problem);
  const taken = entry.versions.find((other) => other.version !== version && other.label?.toLowerCase() === label.toLowerCase());
  if (taken) throw new ApiError(409, "label_taken", `Version ${taken.version} of this bot is labelled ${label} already: pick another label, or take it off that version first`);
}
function versionSources(entry: MockBot, number: number): Record<string, string> {
  const version = entry.versions.find((candidate) => candidate.version === number);
  if (!version) throw new ApiError(404, "not_found", `No version ${number}`);
  if (!version.files) throw new ApiError(404, "source_not_recorded", `Version ${number}'s source was not recorded`);
  return version.files;
}

/**
 * The camel bots in a server, oldest there first (other people's, then Rowan's in the order they were made), and whose
 * look it shows: the first with a look of its own (as the server picks), else camel's.
 */
function serverBots(guildId: string) {
  const mine = state.bots.filter((entry) => !entry.bot.app && entry.bot.bindings.some((binding) => binding.guildId === guildId)).reverse();
  return [
    ...(OTHER_BOTS[guildId] ?? []).map((other) => ({ ...other, mine: false, picture: null as string | null })),
    // Its look's picture, else its uploaded one, as the server gives a row's picture.
    ...mine.map((entry) => ({ id: entry.bot.id, name: entry.bot.name, emoji: entry.bot.avatarEmoji, hasProfile: !!entry.profile, mine: true, picture: entry.profile?.avatarUrl ?? entry.bot.picture ?? null })),
  ];
}
function identityIn(guildId: string) {
  const bots = serverBots(guildId);
  return { bots, shown: bots.find((bot) => bot.hasProfile) ?? null };
}
/** When each bot was added to a server, as the mock tells it: other people's bots on Oct 1, Rowan's a week later. */
const addedAt = (bot: { mine: boolean }) => (bot.mine ? "2026-10-08T15:00:00.000Z" : "2026-10-01T15:00:00.000Z");
/** What of a bot's look a server shows when only its name was refused, as the server says it. */
function updatedHere(botId: string): string {
  const profile = state.bots.find((entry) => entry.bot.id === botId)?.profile;
  const parts = [profile?.avatarUrl && "picture", profile?.bannerUrl && "banner", profile?.bio && "About me"].filter((part): part is string => !!part);
  const list = parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return list ? `${list.charAt(0).toUpperCase()}${list.slice(1)} updated here, name not yet.` : "Name not updated here yet.";
}
/**
 * The other bot whose look a server shows once `botId` has a look of its own, as the server works it out (lookAhead in
 * src/discord/server-profiles.ts): the first bot there with a look, this one counted as having one (serverBots' order
 * is the server's: other people's first, then Rowan's in the order they were made), unless that's this one.
 */
function lookAhead(guildId: string, botId: string): { id: string; name: string } | null {
  const bots = serverBots(guildId);
  if (!bots.some((bot) => bot.id === botId)) return null;
  const first = bots.find((bot) => bot.hasProfile || bot.id === botId)!;
  return first.id === botId ? null : { id: first.id, name: first.name };
}
function serverIdentity(guildId: string, botId: string): ServerIdentity {
  const { bots, shown } = identityIn(guildId);
  const guild = [...GUILDS, BOOK_CLUB].find((candidate) => candidate.id === guildId);
  const strip = ({ hasProfile: _, ...bot }: (typeof bots)[number]) => bot;
  const look = state.looks?.[guildId];
  const added = shown && !look?.addedUnknown ? addedAt(shown) : null;
  const partial = !!(shown && look?.nameRefused);
  return {
    guildId, guildName: guild?.name ?? null,
    reason: shown ? "first" : "none", identityAddedAt: added,
    why: shown ? "it was added here before any other bot with a look" : "camelBot's own look: no bot here has one yet",
    notShown: shown && shown.id !== botId
      ? `This bot shows as ${shown.name} here, because ${shown.name} was added here first. To show this bot's look here, ${shown.mine
        ? `remove ${shown.name}'s look (that changes ${shown.name} in all its servers), or remove ${shown.name} from this server`
        : `${shown.name}'s owner can remove its look, or someone who manages this server can remove ${shown.name}`}. Or connect your own Discord app for this bot.`
      : null,
    identity: shown ? strip(shown) : null,
    withLook: lookAhead(guildId, botId),
    others: bots.filter((bot) => bot !== shown).map(strip),
    state: partial ? "partial" : "applied",
    error: partial ? `${updatedHere(shown!.id)} Someone who manages this server needs to let camelBot change its nickname. Then the name updates on its own.` : null,
    appliedAt: new Date().toISOString(), retryAt: null,
    grantUrl: partial ? `https://discord.com/oauth2/authorize?client_id=1100000000000000001&scope=bot+applications.commands&permissions=274945100864&integration_type=0&guild_id=${guildId}&disable_guild_select=true` : null,
  };
}
/** A bot's uploaded picture, checked as the server checks it: a PNG, JPEG or GIF data: URI. */
function mockPicture(picture: string) {
  if (!/^data:image\/(png|jpeg|gif);base64,/.test(picture)) throw new ApiError(400, "invalid_image", "The avatar must be a PNG, JPEG or GIF image");
}

function serverProfileOf(entry: MockBot): ServerProfile {
  const guilds = [...new Set(entry.bot.bindings.map((binding) => binding.guildId))];
  return { profile: clone(entry.profile ?? null), servers: entry.bot.app ? [] : guilds.map((guild) => serverIdentity(guild, entry.bot.id)) };
}

const subscribers = new Map<string, Set<(message: LiveMessage) => void>>();
function publish(id: string, message: LiveMessage) {
  for (const listener of subscribers.get(id) ?? []) listener(message);
}

type Result = { outcome: EventOutcome; actions: PreviewAction[] };
function runPreview(entry: MockBot, run: (ctx: RunContext) => PreviewAction[]): Result {
  const logs: EventOutcome["logs"] = [];
  const started = performance.now();
  const ctx: RunContext = { user: { id: ME.id, name: ME.name }, botName: entry.bot.name, options: {}, data: entry.testData, log: (level, message) => logs.push({ level, message, at: Date.now() }) };
  try {
    // Messages get ids, as Discord's do: a click names the one its button is on.
    const actions = run(ctx).map((action) => (action.type === "reply" || action.type === "send" ? { ...action, id: snowflake() } : action));
    save(state);
    return { outcome: { ok: true, wallMs: Math.round(12 + Math.random() * 40 + performance.now() - started), cpuMs: 3, logs }, actions };
  } catch (error) {
    const message = `${(error as Error).name}: ${(error as Error).message}`;
    logs.push({ level: "error", message: `${message}\n    at command (bot.ts:9:31)\n    at async handle (bot.ts:1:1)`, at: Date.now() });
    return { outcome: { ok: false, error: message, reason: "code", wallMs: 21, cpuMs: 2, logs }, actions: [] };
  }
}

function recordActivity(entry: MockBot, event: Activity, log: LogLine) {
  entry.events.unshift(event);
  entry.logs.unshift(log);
  entry.bot.lastActivityAt = event.at;
  save(state);
  publish(entry.bot.id, { type: "event", event });
  publish(entry.bot.id, { type: "log", log });
}

const PEOPLE = [{ id: "300000000000000001", name: "kit" }, { id: "300000000000000002", name: "ozzie" }, { id: "300000000000000003", name: "marlowe" }];
function simulateTraffic(entry: MockBot) {
  if (statusOf(entry) === "paused" || !entry.bot.bindings.length) return;
  // A bot whose own app isn't working, or isn't in its server, doesn't answer anyone there.
  const app = entry.bot.app;
  if (app && (app.status !== "ready" || !entry.bot.bindings.some((binding) => appInServer(app.id, binding.guildId)))) return;
  const user = PEOPLE[Math.floor(Math.random() * PEOPLE.length)];
  const commands = entry.versions.find((version) => version.version === entry.bot.releasedVersion)?.commands ?? entry.commands;
  const name = commands[Math.floor(Math.random() * commands.length)] ?? "help";
  const at = Date.now();
  const id = `${entry.bot.id}-ev-${at}`;
  recordActivity(entry, { id, at, version: entry.bot.releasedVersion, kind: "command", name, user, channelName: entry.bot.bindings[0]?.channelName ?? "general", ok: true, wallMs: 15 + Math.round(Math.random() * 90) }, { id: `${id}-log`, at, level: "info", message: `/${name} by ${user.name}`, eventId: id });
}

/**
 * A run in a bot's test channel, by the person (its saved code) or the pretend camel-builder (its draft, `commands`):
 * shown as running, then as what came of it. A message gets the bot's attention as on Discord: its name first
 * ("mochi, hi"), or @camelBot or @camel (@ its app's name under its own app); the welcome bot reads every message.
 */
async function mockPreview(id: string, request: PreviewRequest, actor: PreviewRun["actor"], commands?: readonly string[]): Promise<PreviewRun> {
  const entry = find(id);
  const { clientId, ...asked } = request;
  const mentions = entry.bot.app ? [`@${entry.bot.app.name}`] : ["@camelbot", "@camel"];
  const mentionsBot = asked.kind === "message" && (mentions.some((mention) => asked.content.toLowerCase().startsWith(mention.toLowerCase())) || new RegExp(`^${entry.bot.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([\\s,:]|$)`, "i").test(asked.content));
  // A message's files, as the bot gets them.
  const attachments = asked.kind === "message" ? (asked.attachments ?? []).flatMap((file) => mockRuns.file(file) ?? []) : [];
  // Who said it and where, as the server records them; a reply to the bot addresses it.
  const people = { alex: "Alex", sam: "Sam", pip: "Pip" } as const;
  const where = { ...(asked.as ? { as: people[asked.as] } : {}), ...(asked.channel === "general" ? { channel: "general" } : {}) };
  const replyTo = asked.kind === "message" ? asked.replyTo : undefined;
  const addressed = mentionsBot || !!replyTo;
  const started = mockRuns.start(id, {
    actor, code: actor === "builder" ? "draft" : "saved", clientId: clientId ?? null,
    request: asked.kind === "message"
      ? { kind: "message", content: asked.content, messageId: snowflake(), mentionsBot: addressed, ...(attachments.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}), ...where }
      : asked.kind === "interaction"
        ? { ...asked, attachments: (asked.attachments ?? []).flatMap((file) => mockRuns.file(file) ?? []), ...where }
        : { ...asked, ...where },
  });
  const speaker = asked.as ? people[asked.as] : ME.name;
  await latency();
  // A bot answers a message addressed to it with ctx.ai, at about what a short answer costs.
  const finish = (result: Result, costUsd = 0) => mockRuns.finish(id, started, result.outcome, result.actions, costUsd);
  const has = commands ?? entry.commands;
  if (!has.length && asked.kind !== "message") return finish({ outcome: { ok: false, error: "The saved code does not build yet: the builder is still writing it.", reason: "build", wallMs: 0, logs: [] }, actions: [] });
  if (asked.kind === "command") {
    const command = has.includes(asked.command) ? COMMANDS[asked.command] : undefined;
    if (!command) return finish({ outcome: { ok: false, error: `${entry.bot.name} doesn't have /${asked.command} yet.`, reason: "code", wallMs: 4, logs: [] }, actions: [] });
    return finish(runPreview(entry, (ctx) => command.run({ ...ctx, options: asked.options })));
  }
  if (asked.kind === "interaction" && asked.modal) {
    const answered = [...Object.values(asked.fields ?? {}), ...Object.values(asked.selected ?? {}).flat(), ...Object.entries(asked.checked ?? {}).filter(([, on]) => on).map(([id]) => id)];
    return finish(runPreview(entry, () => [{ type: "reply", message: { content: `📝 Thanks for applying, ${speaker}: ${answered.join(" · ")}`, ephemeral: true } }]));
  }
  if (asked.kind === "interaction" && asked.fields) {
    return finish(runPreview(entry, () => [{ type: "reply", message: { content: `Thanks for the feedback, ${speaker}: “${Object.values(asked.fields!).join(" ")}”`, ephemeral: true } }]));
  }
  if (asked.kind === "interaction") return finish(runPreview(entry, (ctx) => runInteraction(asked.customId, { ...ctx, values: asked.values })));
  if (asked.kind === "schedule") {
    const schedule = mockRuns.schedules(id, entry.kind).find((candidate) => candidate.name === asked.schedule);
    if (!schedule) return finish({ outcome: { ok: false, error: `No schedule or alarm named "${asked.schedule}": the bot hasn't set it (an alarm goes once it fires, by hand or by itself), and its manifest has none`, reason: "request", wallMs: 0, logs: [] }, actions: [] });
    mockRuns.ran(id, schedule.name);
    return finish(runPreview(entry, () => [{ type: "send", channel: "100000000000000001", message: { content: `⏰ Daily roll: 🎲 **${1 + Math.floor(Math.random() * 20)}**` } }]));
  }
  // Every mock bot hears joins, reactions and edits, and says what it saw.
  if (asked.kind === "member") {
    return finish(runPreview(entry, () => [{ type: "send", channel: "100000000000000001", message: { content: asked.action === "leave" ? `**${speaker}** left the server.` : `👋 Welcome to the server, **${speaker}**!` } }]));
  }
  if (asked.kind === "reaction") return finish(runPreview(entry, () => (asked.action === "remove" ? [] : [{ type: "reply", message: { content: `${speaker} reacted ${asked.emoji}` } }])));
  if (asked.kind === "messageEdited") return finish(runPreview(entry, () => [{ type: "reply", message: { content: `✏️ ${speaker} edited a message to “${asked.content}”` } }]));
  if (asked.kind === "messageDeleted") return finish(runPreview(entry, () => [{ type: "send", channel: "100000000000000001", message: { content: "🗑️ A message was deleted." } }]));
  // Something said in voice (the welcome and general bots listen and talk): a transcript for its speech handler, which
  // writes what it heard when it names the bot; nothing is spoken (live, its voice model answers).
  if (asked.kind === "speech") {
    const named = asked.content.toLowerCase().includes(entry.bot.name.toLowerCase());
    const decision = named ? `camel: heard as addressed: it says “${entry.bot.name.toLowerCase()}”` : "camel: heard as not addressed: it says neither the bot's name nor a wake word";
    const answer = `Hi ${speaker}, you said: ${asked.content}`;
    return finish({
      outcome: { ok: true, wallMs: 30, logs: [{ level: "info", message: decision, at: Date.now() }] },
      actions: named ? [{ type: "reply", message: { content: answer } }] : [],
    }, named ? 0.0012 : 0);
  }
  if (asked.kind === "webhook") return finish({ outcome: { ok: false, error: "Webhook handlers are not available in this mock", wallMs: 0, logs: [] }, actions: [] });
  if (asked.kind === "feed") return finish({ outcome: { ok: false, error: "Feed fetching is unavailable in the demo preview", reason: "request", wallMs: 0, logs: [] }, actions: [] });
  // `?mockMedia`: a message that mentions it gets a voice message, a song and a video back (mock/media.ts).
  if (MOCK_MEDIA !== null && addressed) {
    const replies = await mockMediaReplies();
    return finish(runPreview(entry, () => replies));
  }
  const greeting = entry.kind === "welcome" && /\b(hi|hello|hey)\b/i.test(asked.content);
  const messageId = started.request?.messageId;
  return finish(runPreview(entry, (ctx) => {
    if (greeting) return [{ type: "react", emoji: "👋", messageId }, { type: "reply", message: { content: `Welcome aboard, **${ctx.user.name}**! 🎉` } }];
    if (!addressed && !attachments.length) return [];
    // Files: what it got, by name (a voice message by its length).
    if (attachments.length) {
      return [{ type: "reply", message: { content: `Got ${attachments.map((file) => (file.voice ? `your voice message (${Math.round(file.voice.seconds)} s)` : `**${file.name}**`)).join(" and ")}.` } }];
    }
    if (replyTo) return [{ type: "reply", message: { content: `You're welcome, ${speaker}!` } }];
    return [{ type: "reply", message: { content: `Hi ${speaker}${asked.channel === "general" ? " (in #general)" : ""}! Type **/** to see what I can do.` } }];
  }), addressed && !greeting ? 0.0031 : 0);
}

const apps = mockApps(state, latency, find);
/** As the server does after a check or a saved secret: the setup card of a bot on that app goes on once it's ready. */
const appChecked = (appId: string) => {
  for (const entry of state.bots) if (entry.bot.app?.id === appId) answerActivitySetup(entry.bot.id);
};
const LOG_PAGE = Number(new URLSearchParams(window.location.search).get("mockLogs")) || 100;
let userChat: BuilderChat | null = null;

const help = mockHelp(state, latency, () => mockMe(state, { ops: onTeam }), window.location.search);
const sharing = mockSharing(latency, () => state.bots.map((entry) => entry.bot), window.location.search);
mockEditorSecrets({
  count: (id, user) => Object.keys(find(id).secrets ?? {}).filter((name) => secretSetter(id, name) === user).length,
  drop: (id, user) => {
    const entry = find(id);
    for (const name of Object.keys(entry.secrets ?? {})) if (secretSetter(id, name) === user) delete entry.secrets![name];
    save(state);
  },
});
const { pagesAt: publicPagesAt, ...publicLinks } = mockPublicLinks(latency, () => state.bots.map((entry) => entry.bot), window.location.search, () => state.signedIn);
/**
 * A public bot's pages, asked for by its code (PageScope.code): the bot's own pages as the person looking sees them in
 * that server (mock/public-links.ts says who that is). Live only, as the server's code routes: preview or `as` is 400.
 */
function publicPages(code: string, scope: PageScope) {
  if (scope.preview || scope.as) throw new ApiError(400, "invalid_request", "Public dashboards show what is live only");
  return publicPagesAt(code, scope.guild);
}
/** A closed viewer sees the bot as one with only the generated Settings page (any bot but mochi, in mockPages). */
const closedBot = (at: { bot: string; closed: boolean }) => (at.closed ? "bot_closed" : at.bot);
const history = mockHistory(latency, () => state.bots.map((entry) => entry.bot), window.location.search);
/**
 * `?mockTerms=fail`: the first I agree fails, as a server that couldn't be reached; `changed`, it's refused because the
 * Terms changed since the page loaded (409 terms_changed).
 */
let termsFailNext = new URLSearchParams(window.location.search).get("mockTerms");

export const paywallEvents: Parameters<Api["paywallEvent"]>[0][] = [];

export const mockApi: Api = {
  async paywallEvent(body) {
    paywallEvents.push(body);
    if (body.action === "buy" && body.product) mockPurchaseArrives(CREDIT_OFFERS[body.product].credits);
  },
  ...apps,
  async refreshApp(appId) {
    const app = await apps.refreshApp(appId);
    appChecked(appId);
    return app;
  },
  async setAppClientSecret(appId, secret) {
    const app = await apps.setAppClientSecret(appId, secret);
    appChecked(appId);
    return app;
  },
  ...help,
  ...sharing,
  // As the server: the bot, its new owner's now.
  async acceptTransfer(id, transfer) {
    await sharing.acceptTransfer(id, transfer);
    return botView(state, find(id).bot);
  },
  ...publicLinks,
  ...history,
  mode: "mock",
  ops: mockOps(latency, state),
  async creatorMe() { await latency(); return mockCreatorMe(state); },
  async checkCreatorCode(code) { await latency(); return mockCreatorCodeCheck(state, code); },
  async applyCreator(input) { await latency(); return mockApplyCreator(state, input); },
  async addCreatorVideo(input) { await latency(); return mockAddCreatorVideo(state, input); },
  async withdrawCreator() { await latency(); return mockWithdrawCreator(state); },
  async opsCreator(user, input) {
    await latency();
    if (!onTeam) throw new ApiError(403, "not_team", "Creator decisions are for the team only.");
    return mockOpsCreator(state, user, input);
  },
  async redeemCode(code) { await latency(); return mockRedeemCode(state, code); },
  async rewards() { await latency(); return mockRewards(state, window.location.search); },
  async credits(options) { await latency(); return mockCredits(state, window.location.search, options, mockMeResponse(state).credits?.balance); },
  async creditsToday(_fresh?: boolean) { await latency(); return mockCreditsToday(state, window.location.search, mockMeResponse(state).credits?.balance); },
  async referrals() { await latency(); return mockReferrals(state, window.location.search); },
  async referralInvite(code) { await latency(); return mockReferralInvite(code); },
  async me() {
    await latency();
    if (!state.signedIn) return null;
    const referrals = mockReferralsMode(state, window.location.search);
    return { ...mockMe(state, { ops: onTeam }), rewards: mockRewards(state, window.location.search).enabled, ...(referrals && referrals !== "off" ? { referrals: true } : {}) };
  },
  async updateMe(patch) {
    await latency();
    if (patch.preferredLocale !== undefined) ME.preferredLocale = patch.preferredLocale;
    if (patch.notifyOffline !== undefined) ME.notifyOffline = patch.notifyOffline;
    if (patch.notifyTips !== undefined) ME.notifyTips = patch.notifyTips;
    if (patch.notifyReferrals !== undefined) ME.notifyReferrals = patch.notifyReferrals;
    if (patch.notifyCreditsLow !== undefined) ME.notifyCreditsLow = patch.notifyCreditsLow;
    return mockMe(state, { ops: onTeam });
  },
  async createFlowStep() {
    await latency();
  },
  async announcement(id, action) {
    await latency();
    if (state.announcement?.id !== id || state.announcement.closed || !announcementRunning(id, Date.now())
      || state.announcement.actions.includes(action)) return { recorded: false };
    if (action !== "shown" && !state.announcement.actions.includes("shown")) state.announcement.actions.push("shown");
    state.announcement.actions.push(action);
    if (!state.announcement.closed && action !== "shown") state.announcement.closed = action;
    save(state);
    return { recorded: true };
  },
  async booted() {
    await latency();
  },
  async appError() {
    await latency();
  },
  async communityCard(action) {
    await latency();
    if (!state.community) return;
    state.community.actions.push(action);
    if (state.community.bucket === "shown" && !state.community.closed && (action === "join_clicked" || action === "dismissed")) state.community.closed = action === "join_clicked" ? "joined" : "dismissed";
    save(state);
  },
  signIn(options) {
    state.signedIn = true;
    // The sign-in page's button: they agreed by signing in, as the server records it.
    if (options?.agree === TERMS_VERSION) state.termsAgreed = true;
    save(state);
    // The sign-in the real app would start (where it comes back to, its source), for tests, in sessionStorage.
    try {
      window.sessionStorage.setItem("camel-bots:mock:sign-in", signInUrl(window.location, options));
    } catch {
      // Without storage nothing is kept.
    }
    // Back to the same page, without the scenario that would seed it signed out again (nor the switches that would ask
    // what signing in just agreed to, or sign it out again).
    const at = new URL(window.location.href);
    at.searchParams.delete("mock");
    at.searchParams.delete("mockTerms");
    at.searchParams.delete("mockSignedOut");
    // A friend's invite waits for their first camel-builder message (src/app/referrals.ts), so it lands pending.
    window.location.assign(options?.referral ? "/?referred=1&mockReferrals=pending" : signInReturn(at));
  },
  frontDoor(event, source) {
    // What the front door counted (`view:direct`, say), across page loads, in sessionStorage.
    try {
      const key = "camel-bots:mock:front-door";
      window.sessionStorage.setItem(key, JSON.stringify([...JSON.parse(window.sessionStorage.getItem(key) ?? "[]"), `${event}:${source}`]));
    } catch {
      // Without storage nothing is kept.
    }
  },
  async signOut() {
    await latency();
    state.signedIn = false;
    save(state);
  },
  async agreeToTerms(version) {
    await latency();
    const failing = termsFailNext;
    termsFailNext = null;
    if (failing === "fail") throw new ApiError(500, "internal", "Something went wrong");
    if (failing === "changed" || version !== TERMS_VERSION) throw new ApiError(409, "terms_changed", "The Terms changed. Reload the page to read the new ones.");
    state.termsAgreed = true;
    save(state);
    return mockMe(state, { ops: onTeam });
  },
  async guilds() {
    await latency();
    countCall("guilds");
    // None they manage (`?mockServers`): for good, or this once; or Discord's long rate limit, this once.
    if (state.servers) {
      const servers = state.servers;
      if (servers !== "none") {
        state.servers = undefined;
        save(state);
      }
      if (servers === "fail") throw new ApiError(429, "rate_limited", "Discord is rate limiting this; try again in 30 s", 30);
      return [];
    }
    return GUILDS.map((guild) => ({ ...guild, botInstalled: guild.botInstalled || state.installed.includes(guild.id) }));
  },
  // camelBot as it is in Discord, without its pictures (mock mode never asks Discord): the app draws its own stand-ins.
  async camelBot() {
    await latency();
    return { ...CAMEL_BOT };
  },
  async channels(guildId, botId) {
    const app = botId ? find(botId).bot.app : null;
    if (app && !(await apps.appGuilds(app.id)).some((guild) => guild.id === guildId)) {
      throw new ApiError(409, "app_not_installed", "The bot's Discord app is not in that server: add it first");
    }
    await latency();
    const mode = channelsMode;
    channelsMode = null;
    if (mode === "gone") {
      state.installed = state.installed.filter((id) => id !== guildId);
      const guild = GUILDS.find((candidate) => candidate.id === guildId);
      if (guild) guild.botInstalled = false;
      throw new ApiError(409, "app_not_installed", "camel bots is not in that server anymore: install it again");
    }
    if (mode === "limited") throw new ApiError(429, "rate_limited", "Discord is rate limiting this; try again in 2 s");
    if (mode === "empty") return [];
    return clone(CHANNELS[guildId] ?? []);
  },

  async bots() {
    countCall("bots");
    await latency();
    if (botsMode === "fail" && !botsBack()) throw new ApiError(500, "internal", "Listing the bots failed");
    if (botsMode === "slow") await new Promise((resolve) => setTimeout(resolve, 2500));
    return state.bots.map((entry) => botView(state, entry.bot)).sort((a, b) => b.updatedAt - a.updatedAt);
  },
  async bot(id) {
    await latency();
    return botView(state, find(id).bot);
  },
  async setMadeWith(id, shown, expect) {
    await latency();
    const entry = find(id);
    mockSetMadeWith(id, shown, expect);
    return botView(state, entry.bot);
  },
  async createBot({ name: picked, description, avatarEmoji, avatarColor, picture, appId }) {
    await latency();
    fitsRequest({ name: picked, description, avatarEmoji, avatarColor, picture, appId });
    if (picture !== undefined && appId) throw new ApiError(409, "own_app", "Under its own Discord app, a bot's picture is the app's: change it with PATCH /api/apps/{id}.");
    if (picture !== undefined) mockPicture(picture);
    // With appId, under that app from the start and named after it (numbered when taken), as the server does.
    const app = appId ? await apps.app(appId) : null;
    if (app && app.status !== "ready") throw new ApiError(409, "app_unavailable", "That Discord application needs a new bot token first");
    if (app?.botId) throw new ApiError(409, "conflict", "That Discord application already runs another bot. Move that one back first.");
    const names = state.bots.map((entry) => entry.bot.name);
    const name = app ? uniqueName(nameFromApp(app.name), names) : picked ?? "";
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new ApiError(400, "invalid_request", "name: 1-32 letters, digits, - or _");
    const known = app ? null : knownNameRefusal(name);
    if (known) throw new ApiError(409, "known_name", known.text);
    if (names.includes(name)) throw new ApiError(409, "name_taken", `You already have a bot called ${name}`);
    const id = `bot_${(state.seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const entry: MockBot = {
      bot: {
        id, name, description, avatarEmoji: avatarEmoji ?? suggestIdentity(description).emoji, avatarColor: avatarColor ?? null, picture: picture ?? null,
        status: "draft", releasedVersion: null, bindings: [], updatedAt: Date.now(), draftChanged: false, lastActivityAt: null, app: null,
      },
      kind: kindOf(description), commands: [], files: sourceFor(name, []), versions: [], testData: {}, events: [], logs: [], turns: [],
    };
    state.bots.push(entry);
    save(state);
    if (app) await apps.setBotApp(id, app.id);
    return botView(state, find(id).bot);
  },
  async templateStart(id) {
    await latency();
    const start = state.templateStarts?.find(start => start.id === id);
    if (!start) throw new ApiError(404, "not_found", "This start expired. Open its link again.");
    return { slug: start.slug, picks: start.picks, arm: "template", botId: start.bot };
  },
  async startTemplate(id, { pickedMessage, look, lookAvatar, lookBio, customization: _customization, locale, ...input }) {
    const start = state.templateStarts?.find(start => start.id === id);
    if (!start) throw new ApiError(404, "not_found", "This start expired. Open its link again.");
    if (start.bot) return { bot: botView(state, find(start.bot).bot), created: false, templated: true };
    if (locale) ME.preferredLocale = locale;
    const made = await mockApi.createBot(
      input.appId !== undefined
        ? input
        : { ...input, name: uniqueName(input.name, state.bots.map(entry => entry.bot.name)) },
    );
    if (!made.app && look !== false) {
      const avatar = ("picture" in input ? input.picture : undefined) ?? lookAvatar;
      await mockApi.saveServerProfile(made.id, { ...(avatar ? { avatar } : {}), ...(lookBio ? { bio: lookBio } : {}) }).catch(() => {});
    }
    const entry = find(made.id), demo = TEMPLATE_STARTS[start.slug].demo;
    entry.commands = demo?.kind === "command" ? [demo.command] : [];
    entry.files = sourceFor(made.name, entry.commands);
    start.bot = made.id;
    start.picked = !!pickedMessage;
    save(state);
    if (demo) await mockPreview(made.id, demo.kind === "command" ? { ...demo, options: demo.options ?? {} } : demo, "builder", entry.commands);
    return { bot: botView(state, entry.bot), created: true, templated: true };
  },
  async idea(id) {
    await latency();
    const idea = ideas.get(id);
    if (!idea) throw new ApiError(404, "not_found", "This idea expired. Open its link again.");
    return { prompt: idea.prompt, botId: idea.botId && state.bots.some((entry) => entry.bot.id === idea.botId) ? idea.botId : null };
  },
  async startIdea(id, { name, description, avatarEmoji, avatarColor }) {
    const idea = ideas.get(id);
    if (!idea) throw new ApiError(404, "not_found", "This idea expired. Open its link again.");
    if (idea.botId) return { bot: botView(state, find(idea.botId).bot), created: false };
    const bot = await mockApi.createBot({ name: uniqueName(name, state.bots.map((entry) => entry.bot.name)), description, avatarEmoji, avatarColor });
    idea.botId = bot.id;
    return { bot, created: true };
  },
  async webhooks() { return []; },
  async rotateWebhook(_id, name) { return { name, url: "https://bots.example/hooks/test/" + name + "/preview" }; },
  async updateBot(id, patch) {
    await latency();
    fitsRequest(patch);
    const entry = find(id);
    const { paused, resumeSchedule, ...rest } = patch;
    if (rest.picture !== undefined && entry.bot.app) throw new ApiError(409, "own_app", "This bot runs under its own Discord app, whose picture it has everywhere: change it in Settings.");
    if (rest.picture) mockPicture(rest.picture);
    if (rest.avatarColor && !/^#[0-9a-f]{6}$/i.test(rest.avatarColor)) throw new ApiError(400, "invalid_request", "avatarColor: a colour as #rrggbb");
    if (rest.voice !== undefined && !botVoice(rest.voice)) throw new ApiError(400, "invalid_request", `voice: one of ${VOICE_LIST}`);
    // River and Daniel are saved as the voices they are (Rachel and George), as the server does.
    if (rest.voice !== undefined) rest.voice = botVoice(rest.voice)!.id;
    if (rest.name !== undefined) rest.name = rest.name.trim().toLowerCase().replace(/\s+/g, "-");
    if (rest.name !== undefined && !/^[a-z0-9_-]{1,32}$/.test(rest.name)) throw new ApiError(400, "invalid_request", "name: 1-32 letters, digits, - or _");
    if (rest.name !== undefined && rest.name !== entry.bot.name) {
      if (entry.bot.app) throw new ApiError(409, "name_from_app", `${entry.bot.name} runs under its own Discord app, so its name comes from the app's. Rename the app instead.`);
      const known = newNameRefusal(rest.name, entry.bot.name);
      if (known) throw new ApiError(409, "known_name", known.text);
      if (state.bots.some((other) => other !== entry && other.bot.name === rest.name)) throw new ApiError(409, "name_taken", `You already have a bot called ${rest.name}. Pick another name.`);
    }
    Object.assign(entry.bot, rest);
    // Its picture is the latest choice, as the server has it: an emoji or a colour picked replaces an upload.
    if ((rest.avatarEmoji !== undefined || rest.avatarColor !== undefined) && rest.picture === undefined) entry.bot.picture = null;
    if (paused !== undefined) entry.bot.status = paused ? "paused" : "draft";
    if (paused === false || resumeSchedule !== undefined) entry.bot.pausedSchedules = (entry.bot.pausedSchedules ?? []).filter(schedule => paused !== false && schedule.name !== resumeSchedule);
    entry.bot.status = statusOf(entry);
    touch(entry);
    return botView(state, entry.bot);
  },
  async setSafetyLimits(id, limits) {
    await latency();
    fitsRequest(limits);
    const entry = find(id);
    const problem = safetyLimitsProblem(limits, Boolean(entry.bot.app));
    if (problem) throw new ApiError(400, "invalid_request", problem);
    entry.bot.safetyLimits = safetyLimitsChanged(limits) ? { ...structuredClone(limits), setBy: ME.id, setAt: new Date().toISOString() } : undefined;
    touch(entry);
    return botView(state, entry.bot);
  },
  async deleteBot(id) {
    await latency();
    state.bots = state.bots.filter((entry) => entry.bot.id !== id);
    save(state);
  },

  async files(id) {
    await latency();
    return Object.entries(find(id).files).map(([path, content]) => ({ path, size: new Blob([content]).size }));
  },
  async file(id, path) {
    await latency();
    const content = find(id).files[path];
    if (content === undefined) throw new ApiError(404, "not_found", `There's no ${path}.`);
    return content;
  },
  async check(id) {
    await latency();
    const entry = find(id);
    // Welcome and general bots read ordinary messages; the others work with commands and buttons.
    const handlers: CheckResult["handlers"] = entry.kind === "welcome" || entry.kind === "general" ? ["message", "command"] : ["command", "interaction"];
    // A bot with /rules has the form its rules' button opens.
    const modals = entry.commands.includes("rules") ? { modals: clone(MODALS) } : {};
    // The welcome and general bots listen and talk in voice too: the test channel offers voice channel Lounge.
    const voice = entry.kind === "welcome" || entry.kind === "general" ? { listen: true, speak: true } : {};
    return { ok: true, problems: [], manifest: { commands: entry.commands.map((command) => clone(COMMANDS[command].spec)), ...modals, members: true, reactions: true, edits: true, ...voice }, handlers };
  },

  preview: (id, request) => mockPreview(id, request, "person"),
  async uploadPreviewFile(id, file, options) {
    await latency();
    find(id);
    if (file.size > 20 * 1024 * 1024) throw new ApiError(413, "file_too_large", "A file is 20 MB at most, as on Discord");
    return mockRuns.upload(file, options);
  },
  async uploadBuilderFile(file, options) {
    await latency();
    if (file.size > 20 * 1024 * 1024) throw new ApiError(413, "file_too_large", "A file is 20 MB at most, as on Discord");
    const name = options.name.replace(/[^\w.-]+/g, "_") || "file";
    return { path: `/workspace/uploads/web/${Math.random().toString(16).slice(2, 10).padEnd(8, "0")}-${name}`, name: options.name, contentType: file.type || "application/octet-stream", size: file.size };
  },
  async dictate(audio) {
    await latency();
    return { text: audio.size > 44 ? "Welcome new members and give them a role." : "" };
  },
  // The test data, as a kv table of what the mock bot keeps.
  async previewData(id) {
    await latency();
    const data = find(id).testData;
    return { tables: Object.keys(data).length ? [{ name: "kv", columns: [{ name: "key", type: "TEXT" }, { name: "value", type: "TEXT" }], rows: Object.keys(data).length }] : [] };
  },
  async queryPreviewData(id, sql) {
    await latency();
    if (!/^\s*(select|with)\b/i.test(sql)) throw new ApiError(400, "bad_request", "Only one SELECT (or WITH … SELECT) statement: the test data is read here, not changed");
    return { columns: ["key", "value"], rows: Object.entries(find(id).testData).map(([key, value]) => [key, JSON.stringify(value)]) };
  },
  async previewSchedules(id) {
    await latency();
    return mockRuns.schedules(id, find(id).kind);
  },
  async previewServer(id) {
    await latency();
    return mockServerCopy.view(state, find(id));
  },
  async setPreviewServer(id, guild) {
    await latency();
    return mockServerCopy.choose(state, find(id), guild);
  },
  // What the team's counts would get, counted for tests (window.mockCalls: picker_opened, picker_add_clicked).
  async previewServerEvent(id, kind) {
    find(id);
    countCall(kind);
  },
  previewRuns: (id, after, options) => {
    find(id);
    return mockRuns.since(id, after, options);
  },
  // No camelRun here: a short chime, higher for each voice, stands for its line (the limits are the server's).
  async previewVoice(id, voice, text) {
    await latency();
    find(id);
    if (!botVoice(voice)) throw new ApiError(400, "invalid_request", `voice: one of ${VOICE_LIST}`);
    if (text && text.trim().length > 120) throw new ApiError(400, "invalid_request", "text: 120 characters at most");
    return chime(220 + 40 * BOT_VOICES.indexOf(botVoice(voice)!));
  },
  async resetPreview(id) {
    await latency();
    find(id).testData = {};
    // Its test settings go with its test data.
    const own = find(id).config;
    if (own) {
      own.test = {};
      own.rows = Object.fromEntries(Object.entries(own.rows ?? {}).filter(([key]) => !key.startsWith(`${id}:true:`)));
    }
    configGenerations.set(id, (configGenerations.get(id) ?? 0) + 1);
    for (const key of configViews.keys()) if (key.startsWith(`${id}:true:`)) configViews.delete(key);
    save(state);
    mockRuns.reset(id, "person");
    mockRuns.dropSchedules(id);
  },

  async versions(id) {
    await latency();
    const entry = find(id);
    return entry.versions.map((version) => versionView(entry, version)).reverse();
  },
  async release(id, version, label) {
    await latency();
    const entry = find(id);
    let target = entry.versions.find((candidate) => candidate.version === version);
    if (version !== undefined && !target) throw new ApiError(404, "not_found", `There's no version ${version}.`);
    if (label !== undefined) checkLabel(entry, label, version);
    if (!target) {
      if (!entry.commands.length) throw new ApiError(422, "draft_invalid", "Your bot has no commands yet. Ask the builder to make some.");
      target = { version: (entry.versions.at(-1)?.version ?? 0) + 1, createdAt: Date.now(), commands: [...entry.commands], files: { ...entry.files } };
      entry.versions.push(target);
    }
    if (label !== undefined) target.label = label;
    entry.bot.releasedVersion = target.version;
    // Its live version has the saved code's settings now.
    if (entry.config?.liveSchemaless) entry.config.liveSchemaless = false;
    entry.bot.status = statusOf(entry);
    touch(entry);
    return versionView(entry, target);
  },
  async labelVersion(id, version, label) {
    await latency();
    const entry = find(id);
    const target = entry.versions.find((candidate) => candidate.version === version);
    if (!target) throw new ApiError(404, "not_found", `No version ${version}`);
    if (label === null) delete target.label;
    else {
      checkLabel(entry, label, version);
      target.label = label;
    }
    touch(entry);
    return versionView(entry, target);
  },
  async rollback(id, version) {
    await latency();
    const entry = find(id);
    const files = (() => {
      try {
        return versionSources(entry, version);
      } catch (error) {
        if (error instanceof ApiError && error.code === "source_not_recorded") throw new ApiError(409, error.code, error.message);
        throw error;
      }
    })();
    const from = entry.versions.find((candidate) => candidate.version === version)!;
    const copy: MockVersion = { version: (entry.versions.at(-1)?.version ?? 0) + 1, createdAt: Date.now(), commands: [...from.commands], files: { ...files }, rolledBackFrom: version };
    entry.versions.push(copy);
    entry.bot.releasedVersion = copy.version;
    entry.commands = [...from.commands];
    entry.files = { ...files };
    entry.bot.status = statusOf(entry);
    touch(entry);
    return versionView(entry, copy);
  },
  async versionFiles(id, version) {
    await latency();
    return Object.entries(versionSources(find(id), version)).map(([path, content]) => ({ path, size: new Blob([content]).size }));
  },
  async versionFile(id, version, path) {
    await latency();
    const content = versionSources(find(id), version)[path];
    if (content === undefined) throw new ApiError(404, "not_found", `Version ${version} has no file ${path}`);
    return content;
  },
  versionDownloadUrl(id, version) {
    const entry = find(id);
    return `data:application/json,${encodeURIComponent(JSON.stringify({ bot: entry.bot.name, version, files: entry.versions.find((candidate) => candidate.version === version)?.files ?? {} }, null, 2))}`;
  },

  async installUrl(id, guildId, testSettings) {
    await latency();
    const app = find(id).bot.app;
    if (app && !app.oneScreenInstall) throw new ApiError(409, "needs_client_secret", "Add the app's client secret first (Settings), or pick the channel here");
    if (testSettings && (!testSettings.length || testSettings.length > 20 || new Set(testSettings).size !== testSettings.length || testSettings.some(key => !/^[a-z][a-zA-Z0-9_]{0,63}$/.test(key))))
      throw new ApiError(400, "invalid_request", "testSettings must be one comma-separated list of 1 to 20 distinct, valid setting keys");
    // The test settings to copy once the install has published it, as the server seals them in the install's state.
    const query = new URLSearchParams({ bot: id, ...(guildId ? { guildId } : {}), ...(testSettings?.length ? { testSettings: testSettings.join(",") } : {}) });
    return `/mock-discord/install?${query}`;
  },
  async changes(id) {
    await latency();
    const entry = find(id);
    const live = entry.versions.find((version) => version.version === entry.bot.releasedVersion);
    const files: BotChanges["files"] = [];
    for (const path of [...new Set([...Object.keys(entry.files), ...Object.keys(live?.files ?? {})])].sort()) {
      if (path.endsWith(".md")) continue;
      const before = live?.files?.[path];
      if (before === undefined) files.push({ path, change: "added" });
      else if (entry.files[path] === undefined) files.push({ path, change: "removed" });
      else if (before !== entry.files[path]) files.push({ path, change: "changed" });
    }
    // The mock's commands stand for its code when its files didn't change.
    if (!files.length && entry.bot.draftChanged) files.push({ path: "bot.ts", change: "changed" });
    const before = live?.commands ?? [];
    const commands = { added: entry.commands.filter((name) => !before.includes(name)), removed: before.filter((name) => !entry.commands.includes(name)) };
    // Offered at the first publish with settings: never published, or its live version has none.
    const testSettings = entry.bot.releasedVersion === null || !liveHasSettings(id) ? testSettingsOf(id) : [];
    return { live: entry.bot.releasedVersion, liveLabel: live?.label ?? null, nextVersion: (entry.versions.at(-1)?.version ?? 0) + 1, files, capabilities: [], commands, testSettings };
  },
  async nextSteps(id) {
    await latency();
    return find(id).nextSteps ?? { needsChannel: true, voice: null };
  },
  async hello(id) {
    await latency();
    return find(id).hello ?? null;
  },
  async helloAction(id, action) {
    await latency();
    const entry = find(id);
    const offer = entry.hello;
    (entry.helloTold ??= []).push(action);
    if (action !== "shown") entry.hello = null;
    save(state);
    return action === "post" && offer ? `https://discord.com/channels/${offer.guild.id}/${offer.channel.id}/${snowflake()}` : null;
  },
  async reach(id) {
    await latency();
    const reach = find(id).reach ?? { blocked: [], unheard: [], voice: [] };
    // Adding it to a channel answers that channel's unheard messages, as the server's join does.
    const bound = new Set(find(id).bot.bindings.map((binding) => binding.channelId));
    return { ...reach, unheard: reach.unheard.filter((channel) => !bound.has(channel.channelId)) };
  },
  async botPages(id, scope) {
    await latency();
    await mockPagesReady();
    if (scope.code) {
      const at = publicPages(scope.code, scope);
      return mockPages.list(closedBot(at), at.viewer, false);
    }
    // The Discord Activity's, by its session (mock/activity.ts): its bot, as the person sees it.
    if (scope.activity) {
      const at = mockActivity.pagesAt(scope);
      return mockActivity.marked(mockPages.list(at.bot, at.viewer, false));
    }
    return mockPages.list(id, pageViewer(id, scope), scope.preview);
  },
  async botPage(id, page, scope) {
    await latency();
    await mockPagesReady();
    // A public bot's pages, by its code. This build says which kit it draws (real.ts sends `kit=`), so no page gets
    // the old tab's reload line.
    if (scope.code) {
      const at = publicPages(scope.code, scope);
      return mockPages.page(closedBot(at), page, scope, at.viewer, true);
    }
    if (scope.activity) {
      const at = mockActivity.pagesAt(scope);
      return mockActivity.view(mockPages.page(at.bot, page, scope, at.viewer, true));
    }
    return mockPages.page(id, page, scope, pageViewer(id, scope), true);
  },
  async botPageData(id, request) {
    await latency();
    await mockPagesReady();
    if (request.activity) return mockPages.data(request, mockActivity.pagesAt(request).viewer);
    if (request.code) {
      const at = publicPages(request.code, request);
      // As the server does: a closed viewer's data and calls are refused before anything runs.
      if (at.closed) return request.fetches.map(() => ({ ok: false as const, error: { status: 403, code: "page_forbidden", message: "You no longer have access" } }));
      return mockPages.data(request, at.viewer);
    }
    return mockPages.data(request, pageViewer(id, request));
  },
  async botPageCall(id, request) {
    await latency();
    await mockPagesReady();
    if (request.activity) {
      const at = mockActivity.pagesAt(request);
      return mockPages.call(at.bot, request, at.viewer);
    }
    if (request.code) {
      const at = publicPages(request.code, request);
      if (at.closed) throw new ApiError(403, "page_forbidden", "You no longer have access");
      return mockPages.call(at.bot, request, at.viewer);
    }
    return mockPages.call(id, request, pageViewer(id, request));
  },
  async botConfig(id, preview = false, guild = null) {
    return configView(id, preview, guild);
  },
  async setBotConfig(id, patch, preview = false, guild = null) {
    const view = configView(id, preview, guild);
    const key = configKey(id, preview, guild);
    const base = configRow(id, preview), old = configRow(id, preview, guild);
    if (guild !== null && patch.baseRevision === undefined) throw new ApiError(400, "invalid_request", "Server settings need baseRevision. Reload the settings and try again.");
    if (patch.revision !== old.revision || patch.schemaVersion !== base.schemaVersion || (guild !== null && patch.baseRevision !== base.revision)) throw new ApiError(409, "config_conflict", "Configuration changed. Reload settings.");
    const overrides: ConfigOverrides = patch.resetAll ? {} : { ...old.overrides };
    if (guild !== null && !preview) checkTargets(view.schema, guild, patch.values, patch.resetAll ? {} : old.overrides);
    for (const [name, value] of Object.entries(patch.values)) {
      if (!Object.hasOwn(view.schema, name)) throw new ApiError(400, "invalid_request", `Configuration ${name}: no such option`);
      if (value === null) { delete overrides[name]; continue; }
      const field = view.schema[name]!;
      const problem = layerValueProblem(field, value, guild !== null);
      if (problem) throw new ApiError(400, "invalid_request", `Configuration ${name}: ${problem}`);
      overrides[name] = { type: field.type, value };
    }
    const resolved = resolveConfigLayers(base.schema, guild === null ? overrides : base.overrides, guild === null ? undefined : overrides, false);
    if (configValuesTooLarge(resolved.values) || configValuesTooLarge(overrides)) throw new ApiError(400, "invalid_request", "Configuration must fit 32 KiB including its server overrides. Shorten values or reset unused overrides; keep documents in bot storage.");
    // A defaults save stands even when a server's merge would overflow: that server is named, and reads there fall back.
    const overflowingGuilds = guild === null
      ? configView(id, preview).guilds.filter(server => configValuesTooLarge(resolveConfigLayers(base.schema, overrides, configRow(id, preview, server.id).overrides, false).values)).map(server => server.id)
      : [];
    const revision = old.revision + (JSON.stringify(overrides) === JSON.stringify(old.overrides) ? 0 : 1);
    configViews.set(key, { ...old, overrides, revision });
    const own = state.bots.find(entry => entry.bot.id === id)?.config;
    if (own) {
      own.rows = { ...own.rows, [key]: structuredClone({ ...old, overrides, revision }) };
      save(state);
    }
    return { ...configView(id, preview, guild), overflowingGuilds };
  },
  async testSettings(id) {
    await latency();
    return find(id).bot.releasedVersion === null || !liveHasSettings(id) ? [] : testSettingsOf(id);
  },
  async copyTestSettings(id, settings) {
    await latency();
    if (find(id).bot.releasedVersion === null) throw new ApiError(409, "not_published", "Publish the bot first.");
    const keys = settings.map(setting => setting.key);
    if (!keys.length || keys.length > 100 || new Set(keys).size !== keys.length) throw new ApiError(400, "invalid_request", "settings: 1 to 100 different settings");
    // As the server does: each still offered, at the value the person saw, or nothing is copied.
    const offered = liveHasSettings(id) ? testSettingsOf(id) : [];
    if (settings.some(sent => !offered.some(setting => setting.key === sent.key && sameConfigValue(setting.value, sent.value))))
      throw new ApiError(409, "config_conflict", "Test settings changed. Reload and try again.");
    const live = configRow(id, false);
    const values = Object.fromEntries(settings.map(setting => [setting.key, setting.value]));
    return mockApi.setBotConfig(id, { values, revision: live.revision, schemaVersion: live.schemaVersion });
  },
  // Server managers' view (src/api/guild-access.ts): Rowan manages GUILDS with canManage; elsewhere, only their own bots.
  async serverBots(guildId) {
    await latency();
    await mockPagesReady();
    const manages = GUILDS.some((guild) => guild.id === guildId && guild.canManage) && pageViewerMode !== "member";
    const guildName = [...GUILDS, BOOK_CLUB].find((guild) => guild.id === guildId)?.name ?? guildId;
    const own = state.bots.filter((entry) => entry.bot.bindings.some((binding) => binding.guildId === guildId) && configView(entry.bot.id, false).guilds.some((guild) => guild.id === guildId))
      .map((entry) => ({ id: entry.bot.id, name: entry.bot.name, avatarEmoji: entry.bot.avatarEmoji, rights: "owner" as const, hasPage: mockPages.list(entry.bot.id).length > 0 }));
    const others = manages ? (OTHER_BOTS[guildId] ?? []).map((other) => ({ id: other.id, name: other.name, avatarEmoji: other.emoji, rights: "manager" as const, hasPage: mockPages.list(other.id, "guildAdmin").length > 0 })) : [];
    if (!manages && !own.length) throw new ApiError(403, "not_a_manager", "You need Manage Server or Administrator in that server");
    return { guild: { id: guildId, name: guildName }, bots: [...own, ...others].sort((a, b) => a.name.localeCompare(b.name)) };
  },
  async serverBotSettings(guildId, botId) {
    await latency();
    const view = configView(botId, false, guildId);
    return { ...view, guilds: view.guilds.filter((guild) => guild.id === guildId) };
  },
  async setServerBotSettings(guildId, botId, patch) {
    const view = await mockApi.setBotConfig(botId, patch, false, guildId);
    return { ...view, guilds: view.guilds.filter((guild) => guild.id === guildId) };
  },
  async serverBotChannels(guildId, botId) {
    await latency();
    pickerAccess(guildId, botId);
    const server = await recorded(botId);
    if (server) return server.channels;
    return [...configChannelsOf(guildId), ...kit3Channels(guildId.slice(0, 16))];
  },
  async serverBotThreads(guildId, botId) {
    await latency();
    pickerAccess(guildId, botId);
    // The mock's servers have no active threads.
    return [];
  },
  async serverBotRoles(guildId, botId) {
    await latency();
    pickerAccess(guildId, botId);
    const server = await recorded(botId);
    if (server) return server.roles;
    return clone([...(MOCK_ROLES[guildId] ?? []), ...kit3Roles(guildId.slice(0, 15) + "9"), ...kit4Roles()]);
  },
  async previewConfigTargets(botId) {
    await latency();
    find(botId);
    return (await recorded(botId)) ?? previewTargets();
  },
  async serverBotMembers(guildId, botId, q) {
    await latency();
    pickerAccess(guildId, botId);
    const server = await recorded(botId);
    if (server) return searchReplayPeople(server.members, q);
    return searchKit3People(q);
  },
  async serverBotEmojis(guildId, botId) {
    await latency();
    pickerAccess(guildId, botId);
    const server = await recorded(botId);
    if (server) return server.emojis;
    return kit4Emojis();
  },
  // Kit 5: a page's picture field (pages-kit5.ts imitates the server's list, upload and removal).
  async serverBotPictures(guildId, botId) {
    await latency();
    pickerAccess(guildId, botId);
    return kit5Pictures.list();
  },
  async uploadServerBotPicture(guildId, botId, picture, { onProgress }) {
    pickerAccess(guildId, botId);
    return kit5Pictures.upload(picture, onProgress);
  },
  async removeServerBotPicture(guildId, botId, id) {
    await latency();
    pickerAccess(guildId, botId);
    kit5Pictures.remove(id);
  },
  async botSecrets(id) {
    await latency();
    // An editor gets only the secrets they set (after a transfer, the old owner's keys), never anyone else's, marked
    // `mine`; its owner gets every one, with who set it.
    const editor = mockSharingOf(id)?.role === "collaborator";
    const secrets = Object.entries(find(id).secrets ?? {}).filter(([name]) => !editor || secretSetter(id, name) === ME.id)
      .sort(([a], [b]) => a.localeCompare(b)).map(([name, updatedAt]) => ({
        name, updatedAt, hosts: find(id).secretHosts?.[name] ?? null, inBody: find(id).secretInBody?.[name] ?? false,
        ...(editor ? {} : { setBy: { id: secretSetter(id, name), name: MOCK_NAMES[secretSetter(id, name)] ?? null } }),
      }));
    return { secrets, max: 10, available: true, ...(editor ? { mine: true } : {}) };
  },
  async botSecretAsk(id, name) {
    await latency();
    if (mockSharingOf(id)?.role === "collaborator") return { asked: false };
    const asks = find(id).secretAsks;
    return asks && Object.hasOwn(asks, name) ? { asked: true, ...asks[name] } : { asked: false };
  },
  async setBotSecret(id, name, value, hosts, inBody) {
    await latency();
    const entry = find(id);
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || name.length > 40) throw new ApiError(400, "invalid_name", "A secret's name is upper-case letters, digits and _, starting with a letter (like STRIPE_KEY)");
    if (value !== undefined && value.trim().length < 4) throw new ApiError(400, "invalid_value", "A secret's value is at least 4 characters");
    const secrets = (entry.secrets ??= {});
    if (!(name in secrets) && Object.keys(secrets).length >= 10) throw new ApiError(409, "too_many", "A bot has 10 secrets at most: remove one it doesn't use first");
    if (hosts !== undefined || !(name in secrets)) (entry.secretHosts ??= {})[name] = hosts ?? [];
    if (inBody !== undefined || !(name in secrets)) (entry.secretInBody ??= {})[name] = inBody ?? false;
    secrets[name] = new Date().toISOString();
    (entry.secretSetBy ??= {})[name] = ME.id;
    delete entry.secretAsks?.[name];
    save(state);
    return { name, hosts: entry.secretHosts?.[name] ?? null, inBody: entry.secretInBody?.[name] ?? false, updatedAt: secrets[name] };
  },
  async removeBotSecret(id, name) {
    await latency();
    const entry = find(id);
    if (!entry.secrets?.[name]) throw new ApiError(404, "not_found", `No secret ${name}`);
    // Whoever set it can remove it while they can open the bot; an editor, only theirs.
    if (mockSharingOf(id)?.role === "collaborator" && secretSetter(id, name) !== ME.id) throw new ApiError(403, "owner_only", "Only the bot's owner can remove secrets");
    delete entry.secrets[name];
    save(state);
  },
  async serverProfile(id) {
    await latency();
    return serverProfileOf(find(id));
  },
  async saveServerProfile(id, patch) {
    await latency();
    fitsRequest(patch);
    const entry = find(id);
    if (entry.bot.app) throw new ApiError(409, "own_app", "This bot runs under its own Discord app, whose name and picture it has everywhere: change them in Settings.");
    if (patch === null) {
      // Its look goes, as the server does: its picture in Camel stays.
      entry.profile = null;
    } else {
      const name = patch.displayName?.trim();
      if (name && name.length > 32) throw new ApiError(400, "invalid_request", "The display name must be at most 32 characters");
      // A new one can't be a known name; the one it has stays.
      const known = name ? newNameRefusal(name, entry.profile?.displayName) : null;
      if (known) throw new ApiError(400, "known_name", known.text);
      if (patch.bio && !aboutMeFits(patch.bio, "camelApp")) {
        throw new ApiError(400, "invalid_request", aboutMeTooLong("camelApp", patch.bio));
      }
      for (const image of [patch.avatar, patch.banner]) {
        if (image && !/^data:image\/(png|jpeg|gif);base64,/.test(image)) throw new ApiError(400, "invalid_image", "The picture must be a PNG, JPEG or GIF image");
      }
      const before = entry.profile ?? { displayName: null, bio: null, avatarUrl: null, bannerUrl: null, updatedAt: "" };
      entry.profile = {
        displayName: patch.displayName === undefined ? before.displayName : name || null,
        bio: patch.bio === undefined ? before.bio : ownAboutMe(patch.bio).trim() || null,
        avatarUrl: patch.avatar === undefined ? before.avatarUrl : patch.avatar,
        bannerUrl: patch.banner === undefined ? before.bannerUrl : patch.banner,
        updatedAt: new Date().toISOString(),
      };
    }
    save(state);
    return serverProfileOf(entry);
  },
  async bind(id, guildId, channelId) {
    await latency();
    const entry = find(id);
    const guild = GUILDS.find((candidate) => candidate.id === guildId);
    // A channel picked where the install put it in every channel (a voice bot's) takes its place.
    entry.bot.bindings = entry.bot.bindings.filter((binding) => !(binding.guildId === guildId && binding.auto));
    if (guild && channelId === ALL_CHANNELS) {
      // Every channel, in place of its channels there.
      entry.bot.bindings = [...entry.bot.bindings.filter((binding) => binding.guildId !== guildId), { guildId, guildName: guild.name, channelId: null, channelName: "a channel", allChannels: true }];
      entry.bot.status = statusOf(entry);
      touch(entry);
      announceMockAdd(id, guildId, channelId);
      return botView(state, entry.bot);
    }
    const channel = CHANNELS[guildId]?.find((candidate) => candidate.id === channelId);
    if (!guild || !channel) throw new ApiError(404, "not_found", "That channel isn't there anymore.");
    // Its first go-live: the success screen offers its hello (the server's test arm; the mock offers it to everyone).
    if (!entry.bot.bindings.length && entry.hello === undefined) entry.hello = { text: mockHello(entry), guild: { id: guild.id, name: guild.name }, channel: { id: channel.id, name: channel.name } };
    if (!entry.bot.bindings.some((binding) => binding.channelId === channelId || (binding.guildId === guildId && binding.allChannels))) {
      entry.bot.bindings.push({ guildId, guildName: guild.name, channelId, channelName: channel.name });
    }
    entry.bot.status = statusOf(entry);
    touch(entry);
    announceMockAdd(id, guildId, channelId);
    return botView(state, entry.bot);
  },
  async unbind(id, guildId, channelId) {
    await latency();
    const entry = find(id);
    entry.bot.bindings = entry.bot.bindings.filter((binding) => (channelId === ALL_CHANNELS ? !(binding.guildId === guildId && binding.allChannels) : binding.channelId !== channelId));
    touch(entry);
  },

  async events(id, _cursor, options) {
    await latency();
    // As the server: with hideIgnored, a page of only what shows, saying whether it left any out of what it covers.
    const events = find(id).events;
    if (!options?.hideIgnored) return { items: clone(events.slice(0, 50)), nextCursor: null };
    const shown = events.filter((event) => !wasIgnored(event)).slice(0, 50);
    const reach = shown.length === 50 ? shown[49].at : -Infinity;
    return { items: clone(shown), nextCursor: null, hidden: events.some((event) => wasIgnored(event) && event.at >= reach) };
  },
  async logs(id, cursor) {
    countCall("logs");
    await latency();
    // Pages of 100, or `?mockLogs=<n>` to see paging with a few lines; the cursor is where the next page starts.
    const from = Number(cursor ?? 0);
    const lines = find(id).logs;
    const next = from + LOG_PAGE;
    return { items: clone(lines.slice(from, next)), nextCursor: next < lines.length ? String(next) : null };
  },
  live(id, onMessage) {
    const set = subscribers.get(id) ?? new Set();
    set.add(onMessage);
    subscribers.set(id, set);
    const timer = window.setInterval(() => {
      const entry = state.bots.find((candidate) => candidate.bot.id === id);
      if (entry && Math.random() < 0.6) simulateTraffic(entry);
    }, 5000);
    return () => {
      set.delete(onMessage);
      window.clearInterval(timer);
    };
  },
  async builderState() {
    await latency();
    return mockBuilderState(state);
  },
  async builderBudget() {
    await latency();
    const fraction = new URLSearchParams(window.location.search).get("mockBudget");
    return fraction === null ? mockBuilderBudget(window.location.search) ?? mockRuns.budget() : { dailyUsd: FREE_TIER.builderDailyUsd, spentUsd: (Number(fraction) || 0) * FREE_TIER.builderDailyUsd, previewsUsd: 0 };
  },
  async managerBrief(briefId) {
    await latency();
    return { id: briefId, status: "running", state: "sent", error: null, answer: null };
  },
  async stopManagerBrief() {
    await latency();
  },
  async tokenRequest(id) {
    await latency();
    const row = state.tokenRequests?.find((entry) => entry.id === id);
    if (!row) throw new ApiError(404, "not_found", "That request isn't there anymore.");
    return clone(row);
  },
  async submitTokenRequest(id, token) {
    const row = state.tokenRequests?.find((entry) => entry.id === id);
    if (!row) {
      await latency();
      throw new ApiError(404, "not_found", "That request isn't there anymore.");
    }
    // Closed: answered, expired, or camel-builder stopped waiting (a new message, stop).
    if (row.state !== "pending" || !tokenWaiting(id)) {
      await latency();
      throw new ApiError(409, "request_closed", "camel-builder isn't waiting for this token anymore.");
    }
    // A token that doesn't work fails here, and the request stays open.
    const app = row.purpose === "replace" && row.app ? await apps.replaceAppToken(row.app.id, token) : await apps.connectApp(token);
    row.state = "done";
    row.app = { id: app.id, name: app.name, status: app.status };
    save(state);
    return { app, answered: answerTokenRequest(id) };
  },
  /** Mock mode: any request is for the first of your apps (camel-builder's mock doesn't ask for secrets). */
  async secretRequest(id) {
    await latency();
    const app = state.apps[0]?.app;
    if (!app) throw new ApiError(404, "not_found", "That request isn't there anymore.");
    return {
      id, app: { id: app.id, name: app.name }, state: app.clientSecret ? "done" : "pending", expiresAt: Date.now() + 86_400_000,
      installRedirectUri: app.installRedirectUri, oauthPortalUrl: app.oauthPortalUrl,
    };
  },
  async submitSecretRequest(id, secret) {
    const request = await mockApi.secretRequest(id);
    // `?mockSecretRequest=closes`: it was answered elsewhere (another tab) after this page loaded.
    if (request.state !== "pending" || new URLSearchParams(window.location.search).get("mockSecretRequest") === "closes") {
      throw new ApiError(409, "request_closed", "A client secret was added for this already.");
    }
    const app = await apps.setAppClientSecret(request.app.id, secret);
    appChecked(app.id);
    return { app, answered: false };
  },
  exportUrl: (id) => `data:application/json,${encodeURIComponent(JSON.stringify({ bot: id, testData: find(id).testData }))}`,

  async autocompleteSession() {
    throw new ApiError(503, "autocomplete_unavailable", "Autocomplete is not enabled in mock mode.");
  },
  async builder() {
    await latency();
    // The person's one chat, about all their bots: the same one each time the page opens it (until a reload), as the
    // real one lives on the server, with what it's waiting on.
    const chat = (userChat ??= mockUserBuilder(state, {
      invite: sharing.invite,
      release: (bot, version) => mockApi.release(bot, version), rollback: (bot, version) => mockApi.rollback(bot, version), remove: (bot) => mockApi.deleteBot(bot),
      look: (bot, patch) => mockApi.saveServerProfile(bot, patch),
      preview: (bot, request, commands) => mockPreview(bot, request, "builder", commands),
      news: () => mockRuns.news((bot) => state.bots.find((entry) => entry.bot.id === bot)?.bot.name),
      template: (text, viewing) => {
        const start = state.templateStarts?.findLast(start => start.bot && !start.delivered);
        const bot = start && state.bots.find(entry => entry.bot.id === start.bot)?.bot;
        if (!start || !bot) return null;
        const mention = /^@([^\s]+)(?:\s+|$)/.exec(text);
        if (mention ? mention[1].toLowerCase() !== bot.name.toLowerCase() : (viewing ?? state.openBot) !== bot.id) return null;
        start.delivered = true;
        save(state);
        return templateStartBlock({ ...start, bot: bot.id }, bot.name, start.picked, { locale: ME.preferredLocale });
      },
      team: () => {
        const pending = (state.teamMessages ?? []).filter((message) => !message.delivered);
        for (const message of pending) message.delivered = true;
        save(state);
        return pending.length ? pending.map(teamMessageBlock).join("\n\n") : null;
      },
    }));
    // Each page that opens it lets go of its own listeners only, not another's.
    const mine = new Set<() => void>();
    return {
      ...chat,
      subscribe(listener) {
        const off = chat.subscribe(listener);
        mine.add(off);
        return () => {
          off();
          mine.delete(off);
        };
      },
      destroy() {
        for (const off of mine) off();
        mine.clear();
      },
    };
  },
};

/**
 * The fake Discord install page, in a tab of its own (from a card in the chat): it comes back to the bot's page there,
 * signed in as in the tab it came from, as a real browser's cookie would be.
 */
export function mockSignedIn() {
  state.signedIn = true;
  save(state);
}

/** The fake Discord install page calls this when you "authorize". */
export function mockInstall(guildId: string, botId?: string) {
  // A bot under its own app: that app joins the server.
  const app = botId ? find(botId).bot.app : null;
  if (app) return mockInstallApp(app.id, guildId);
  if (!state.installed.includes(guildId)) state.installed.push(guildId);
  save(state);
}

/**
 * What the install callback does with a channel (every channel, for a voice bot that needs none): release when needed,
 * copy the test settings its link carried (`testSettings`), then bind, as the server does. The copy is best effort: a
 * key no longer offered copies nothing, and the install stands. Says how the copy went, for the way back
 * (`testSettings`: how many, or "failed").
 */
export async function mockAdd(botId: string, guildId: string, channelId: string, options: { auto?: boolean; testSettings?: string[] } = {}): Promise<{ testSettings?: string }> {
  const entry = find(botId);
  const live = entry.bot.releasedVersion !== null;
  if (!entry.bot.bindings.some((binding) => binding.channelId === channelId) && (!live || (!entry.bot.bindings.length && entry.bot.draftChanged))) {
    await mockApi.release(botId);
  }
  let copied: { testSettings?: string } = {};
  if (options.testSettings?.length) {
    const picked = testSettingsOf(botId).filter((setting) => options.testSettings!.includes(setting.key));
    copied = picked.length === options.testSettings.length
      ? await mockApi.copyTestSettings(botId, picked.map(({ key, value }) => ({ key, value }))).then(() => ({ testSettings: String(picked.length) }), () => ({ testSettings: "failed" }))
      : { testSettings: "failed" };
  }
  await mockApi.bind(botId, guildId, channelId);
  if (options.auto) {
    const binding = entry.bot.bindings.find((candidate) => candidate.guildId === guildId && candidate.allChannels);
    if (binding) binding.auto = true;
    save(state);
  }
  return copied;
}

/**
 * The app was added to a server (no `channelId`), or a bot to a channel, in another tab (the pretend Discord screen's,
 * or the bot's page it came back to): every tab's mock takes it (BroadcastChannel), as the server would tell them all.
 * One that has it there already does nothing, so tabs don't echo it back and forth.
 */
const CHANNEL = "camel-bots:mock-installs";
export function announceMockAdd(botId: string | undefined, guildId: string, channelId?: string) {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage({ botId, guildId, channelId });
    channel.close();
  } catch {
    // No BroadcastChannel: only this tab knows.
  }
}
// One listener a page. An open channel is never collected, and it holds this copy of the mock (its state and every
// module it imported). Loading the mock again in the same page (a test's vi.resetModules, a hot reload) closes the one
// before, so the old copy can go and its stale state no longer takes adds. pages-replay.test.ts loads the mock for
// each of its 487 tests: with every copy kept, its worker reached its 2 GB heap and crashed (docs/ci.md, "Flaky tests
// fixed").
const LISTENING: unique symbol = Symbol.for(CHANNEL);
try {
  const page = globalThis as { [LISTENING]?: BroadcastChannel };
  page[LISTENING]?.close();
  const listening = page[LISTENING] = new BroadcastChannel(CHANNEL);
  listening.onmessage = (event: MessageEvent<{ botId?: string; guildId: string; channelId?: string }>) => {
    const { botId, guildId, channelId } = event.data;
    // camelBot alone, added to a server (the test channel's picker): no bot goes in.
    if (!botId) return mockInstall(guildId);
    const entry = state.bots.find((candidate) => candidate.bot.id === botId);
    if (!entry) return;
    if (!channelId) return mockInstall(guildId, botId);
    if (entry.bot.bindings.some((binding) => binding.guildId === guildId && (binding.channelId === channelId || (channelId === ALL_CHANNELS && binding.allChannels)))) return;
    mockInstall(guildId, botId);
    void mockAdd(botId, guildId, channelId).catch(() => undefined);
  };
} catch {
  // No BroadcastChannel.
}
