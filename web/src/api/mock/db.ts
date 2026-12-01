import { CREATOR_STATUSES, type CreatorStatus } from "@shared/creators";
import type { ConfigSchema, ConfigValue } from "@shared/bot-config";
import { mockSharingOf } from "./sharing";
import type { CreatorMe, OpsCreators } from "../types";
import { ApiError, type Activity, type Binding, type Bot, type BotProfile, type BotReach, type Channel, type DiscordApp, type Guild, type LogLine, type MeEmail, type MeResponse, type NextSteps, type HelloAction, type HelloDraft, type TeamMessage, type TokenRequest } from "../types";
import { COMMANDS } from "./commands";
import { mockMadeWith } from "./made-with";
import { usesInLastDay } from "@/lib/activity";
import { DEFAULT_VOICE } from "@shared/voices";
import { MAX_APPS } from "@/lib/app-setup";
import { CREATOR_ANNOUNCEMENT, DASHBOARDS_ANNOUNCEMENT, INVITE_ANNOUNCEMENT, PLANS_ANNOUNCEMENT, VOICE_ANNOUNCEMENT, type Announcement } from "@shared/announcements";

/** The mock server's state, kept in sessionStorage so reloads (and the fake Discord redirect) keep it. */

/** `files` is null for a version released before code was kept; `rolledBackFrom`, the version a rollback copied. */
export interface MockVersion { version: number; createdAt: number; commands: string[]; files: Record<string, string> | null; rolledBackFrom?: number; label?: string }
/** A bot as kept: its channels without whether camel is in their servers, which `botView` reads (as the server's join does). */
export type StoredBot = Omit<Bot, "bindings" | "notAddedChannels" | "pausedSchedules" | "avatarColor" | "picture" | "voice" | "chatsInDms"> & {
  bindings: Array<Omit<Binding, "camelInstalled">>;
  /** Its manifest's `dmChat`: it chats in DMs with camelBot while published, on Camel's app, and not paused. */
  dmChat?: boolean;
  notAddedChannels?: Bot["notAddedChannels"];
  pausedSchedules?: Bot["pausedSchedules"];
  /** Its voice (@shared/voices); none: the default. */
  voice?: string;
  /** Its picture: its emoji on this colour (none: its own), or an uploaded one (a data: URI). */
  avatarColor?: string | null;
  picture?: string | null;
};
export interface MockBot {
  bot: StoredBot;
  kind: Kind;
  /** The draft: its commands and files (what the preview runs). */
  commands: string[];
  files: Record<string, string>;
  versions: MockVersion[];
  testData: Record<string, number | string>;
  events: Activity[];
  logs: LogLine[];
  /** Where messages can't reach it (`?mock=reach`, `?mock=unheard`). */
  reach?: BotReach;
  /** What adding it asks next (`?mock=voice`: a voice bot that needs no text channel); none: a channel, no voice steps. */
  nextSteps?: NextSteps;
  /** Its hello, offered on the success screen after its first add (src/api/first-users.ts); null once answered. */
  hello?: HelloDraft | null;
  /** What the success screen told the server about it (POST /api/bots/{id}/hello), in order. */
  helloTold?: HelloAction[];
  /** Its secrets: name → when set (the mock keeps no value). */
  secrets?: Record<string, string>;
  secretHosts?: Record<string, string[]>;
  /** Who set each secret (its owner's, unless said): an editor sees and removes only their own. */
  secretSetBy?: Record<string, string>;
  secretInBody?: Record<string, boolean>;
  secretAsks?: Record<string, { hosts?: string[]; inBody?: boolean }>;
  /** Its look in its servers on Camel's app (images as data: URIs). */
  profile?: BotProfile | null;
  /**
   * Its settings, when it isn't mochi (whose are ./index's example): their declaration, and the bot-wide values saved
   * while testing it (`?mock=first-publish`: penny's). Reset test data takes the test values away. `liveSchemaless`:
   * its live version came before its settings (`?mock=first-settings`), until its next publish. `rows`: its saved
   * settings by ./index's config key, kept so a reload doesn't forget them (mochi's are forgotten).
   */
  config?: { schema: ConfigSchema; test: Record<string, ConfigValue>; liveSchemaless?: boolean; rows?: Record<string, { schema: ConfigSchema; overrides: Record<string, { type: string; value: ConfigValue }>; revision: number; schemaVersion: string }> };
  /** The builder chat's turns so far (rebuilt into a snapshot on load). */
  turns: Array<{ user: string; steps: Array<{ name: string; args: Record<string, unknown>; result: string }>; reply: string; at: number }>;
}
/** A connected Discord app, with the token the mock "Discord" knows it by (the real server never shows one). */
export interface MockApp { app: DiscordApp; token: string; nameChanges: number[]; pictureChanges?: number[] }
/** One turn of the person's camel-builder chat (about all their bots): what they said, the tool calls, the reply. */
export interface MockTurn {
  id: string;
  user: string;
  at: number;
  /** The bot open in the app when it was sent (the message's metadata). */
  viewing?: string;
  /** Its tool calls; `file`: what a present_file call showed (an image it drew), shown in its message. */
  parts: Array<{ name: string; args: Record<string, unknown>; result: string; error?: boolean; file?: { path: string; name: string; contentType: string; url: string } }>;
  reply: string;
}
export interface MockState {
  templateStarts?: Array<{ id: string; slug: string; picks: string[]; bot: string | null; picked: boolean; delivered?: boolean }>;
  signedIn: boolean;
  creatorStatus?: CreatorStatus;
  creator?: CreatorMe;
  creatorVideos?: Array<CreatorMe["videos"][number] & { creator: string; newProfileKey?: string | null; decidedAt?: string | null; decidedBy?: string | null }>;
  creatorReferred?: boolean;
  opsCreators?: OpsCreators;
  opsCreatorAccounts?: Record<string, CreatorMe>;
  referralsMode?: string;
  rewardsMode?: string;
  redeemedCodes?: string[];
  redeemedCodeMonth?: string;
  bots: MockBot[];
  installed: string[];
  seq: number;
  apps: MockApp[];
  /** The person's camel-builder chat, made from the bots' own builder turns when it first opens. */
  chat?: MockTurn[];
  /** The bot whose draft camel-builder has open at /bot. */
  openBot?: string | null;
  /** Bot tokens camel-builder asked for. */
  tokenRequests?: TokenRequest[];
  /** Of those, the ones it asked for in a Discord DM (`?mock=dm-token`): it waits there, and their page takes the token. */
  dmTokenRequests?: string[];
  /** Messages from the camel team (`?mockTeam`): shown in the chat until the next message takes them to camel-builder. */
  teamMessages?: Array<TeamMessage & { delivered?: boolean }>;
  /**
   * How a server's look stands, past the rule (`?mock=looks`): `addedUnknown`, when its look's bot was added isn't known
   * (added before such times were kept); `nameRefused`, everything but the name is shown (camel lacks Change Nickname).
   */
  looks?: Record<string, { addedUnknown?: boolean; nameRefused?: boolean }>;
  /** The person's email (`?mockEmail`, or added with a code); not set yet: Discord's (mock/help.ts). */
  email?: MeEmail | null;
  /**
   * Whether they agreed to the Terms as they are now (/api/me's termsAgreed): `?mockTerms=ask` (`fail`, `changed`,
   * `again`) false, so the dialog asks; signing in with the sign-in page's button, or its I agree, true. Not set: agreed.
   */
  termsAgreed?: boolean;
  /**
   * Whether they agreed to an earlier version (`?mockTerms=again`): until they agree now, /api/me's termsChanged, so the
   * dialog says what changed.
   */
  termsChanged?: boolean;
  /**
   * The camelAI community card (`?mockCommunity=shown` or `holdout`): its bucket, on the first live bot in the list
   * (mochi, seeded); closed once Join or × is clicked. `actions`: what the page told the server, every time (the server
   * keeps each once).
   */
  community?: { bucket: "shown" | "holdout"; botId: string | null; closed?: "joined" | "dismissed"; actions: string[] };
  /**
   * An announcement in the chat (`?mockAnnouncement=voice|invite|dashboards`): the server says this account gets it (it
   * stands for having a live bot and none that uses voice), until Try it or × closes it, or it ends. `actions`: what the
   * page told the server. A window leaves the audience as soon as shown is in actions.
   */
  announcement?: { id: Announcement; closed?: "tried" | "dismissed"; actions: string[] };
  /**
   * The servers they manage (GET /api/guilds), past the usual ones: `?mockServers=none`, none; `later`, none the first
   * time they're asked, then the usual ones (they made a server meanwhile); `fail`, Discord's long rate limit the first
   * time (not retried by itself), then the usual ones.
   */
  servers?: "none" | "later" | "fail";
  /**
   * The server each bot's test channel copies, as the person picked it (docs/test-server-copy.md): a server's id, or
   * null for the made-up server. A bot not here has it worked out (mock/server-copy.ts). `?mockServerCopy=gone`: mochi's
   * pick is Study Hall, which camelBot isn't in, so its copy fails.
   */
  copies?: Record<string, string | null>;
}

export type Kind = "dice" | "trivia" | "welcome" | "poll" | "general";
export const KIND_FEATURES: Record<Kind, string[]> = {
  dice: ["roll", "stats", "help"],
  trivia: ["trivia", "score", "help"],
  welcome: ["welcome", "rules", "help"],
  poll: ["poll", "help"],
  general: ["ping", "hello", "help"],
};
export function kindOf(description: string): Kind {
  if (/\b(dice|roll|d20|rpg|dnd)\b/i.test(description)) return "dice";
  if (/\b(trivia|quiz|question)\b/i.test(description)) return "trivia";
  if (/\b(welcome|greet|onboard|new member)\b/i.test(description)) return "welcome";
  if (/\b(poll|vote|survey)\b/i.test(description)) return "poll";
  return "general";
}

/** The signed-in person, as /api/me answers (mock/help.ts puts their email in). */
export const ME: MeResponse & { username: string } = { username: "rowan", id: "200000000000000001", name: "Rowan", avatarUrl: null, sharedActivity: true, preferredLocale: null, email: "rowan@example.com", emailSource: "discord", notifyOffline: true, notifyTips: true, notifyReferrals: true, notifyCreditsLow: false };
/** A made-up server's picture, in the page itself (mock mode and its tests call nothing outside). */
const serverPicture = (fill: string, art: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${fill}"/>${art}</svg>`)}`;
/** Two of them have a picture (a die, a book) and two don't, so both show. */
export const GUILDS: Guild[] = [
  { id: "900000000000000001", name: "Cozy Corner", iconUrl: null, canManage: true, botInstalled: true },
  {
    id: "900000000000000002", name: "Dice Goblins", canManage: true, botInstalled: true,
    iconUrl: serverPicture("#2b8a3e", `<rect x="16" y="16" width="32" height="32" rx="7" fill="#fff"/><g fill="#2b8a3e"><circle cx="24.5" cy="24.5" r="3.5"/><circle cx="32" cy="32" r="3.5"/><circle cx="39.5" cy="39.5" r="3.5"/></g>`),
  },
  {
    id: "900000000000000003", name: "Study Hall", canManage: true, botInstalled: false,
    iconUrl: serverPicture("#e67700", `<path d="M13 21q9-4 18 1v24q-9-5-18-1zM51 21q-9-4-18 1v24q9-5 18-1z" fill="#fff"/>`),
  },
  { id: "900000000000000004", name: "Pixel Pals", iconUrl: null, canManage: false, botInstalled: false },
];
/**
 * A server Rowan is in without Manage Server, so their list of servers (GET /api/guilds) leaves it out. camel is in it,
 * and a bot of theirs can be in one of its channels, put there with `/camel add` (Manage Channels is enough for that).
 */
export const BOOK_CLUB = { id: "900000000000000005", name: "Book Club", botInstalled: true };
/** Someone else's server, where they added a bot of Rowan's with its public link (`?mock=other-server`). Its id sorts before every server of Rowan's. */
export const NIGHT_OWLS = { id: "890000000000000001", name: "Night Owls" };

/**
 * Other people's camel bots in Rowan's servers, added before any of theirs: Dice Goblins has goblin-gm, with a look of its
 * own, so a bot of Rowan's there shares goblin-gm's look (goblin-gm was added first).
 */
export const OTHER_BOTS: Record<string, Array<{ id: string; name: string; emoji: string; hasProfile: boolean }>> = {
  "900000000000000002": [{ id: "b00000000000000aa", name: "goblin-gm", emoji: "🧙", hasProfile: true }],
};

/** Whether camel is in a server: from the start, or added since. */
export const camelIn = (state: MockState, guildId: string) => state.installed.includes(guildId) || [...GUILDS, BOOK_CLUB].some((guild) => guild.id === guildId && guild.botInstalled);
/** A bot as the server sends it, with whether camel is in each of its channels' servers now, and its uses of the day. */
/**
 * A request body the server takes: 1 MiB at most (src/discord/http.ts), above which it answers 413 with no JSON, which
 * the web shows as "Something went wrong. Try again." (web/src/api/real.ts), as a request the mock gets here would.
 */
export function fitsRequest(body: unknown): void {
  if (new Blob([JSON.stringify(body)]).size > 1 << 20) throw new ApiError(413, "http_413", "Something went wrong. Try again.");
}

export function botView(state: MockState, bot: StoredBot): Bot {
  const events = state.bots.find((entry) => entry.bot.id === bot.id)?.events ?? [];
  const { dmChat, ...shown } = bot;
  return structuredClone({
    ...shown, avatarColor: bot.avatarColor ?? null, voice: bot.voice ?? DEFAULT_VOICE, picture: bot.app ? null : (bot.picture ?? null), usesLast24h: usesInLastDay(events), notAddedChannels: bot.notAddedChannels ?? [], pausedSchedules: bot.pausedSchedules ?? [],
    // Its released version has one database and pages others could see: every released own-app bot, in the mock.
    ...(bot.app && bot.releasedVersion !== null ? { strangerPagesHidden: true } : {}),
    chatsInDms: !!dmChat && !bot.app && bot.releasedVersion !== null && bot.status !== "paused",
    bindings: bot.bindings.map((binding) => ({ ...binding, camelInstalled: camelIn(state, binding.guildId) })),
    // Its "Made with camelAI" line with ?mockCredits (./made-with); the server sends it in one bot's answers only.
    ...(mockMadeWith(bot.id) ? { madeWith: mockMadeWith(bot.id) } : {}),
    // Shared in the mock (./sharing): with ?mockShared=<id>, or once shared on its page.
    ...(mockSharingOf(bot.id) ? { sharing: mockSharingOf(bot.id) } : {}),
  });
}
export const CHANNELS: Record<string, Channel[]> = {
  "900000000000000001": [
    { id: "910000000000000001", name: "general", category: "Text channels" },
    { id: "910000000000000002", name: "bot-playground", category: "Text channels" },
    { id: "910000000000000003", name: "memes", category: "Text channels" },
    { id: "910000000000000004", name: "announcements", category: "Info" },
  ],
  "900000000000000002": [
    { id: "920000000000000001", name: "tavern", category: "Campaign" },
    { id: "920000000000000002", name: "dice-tower", category: "Campaign" },
    { id: "920000000000000003", name: "off-topic", category: "Chat" },
  ],
  "900000000000000003": [
    { id: "930000000000000001", name: "general", category: null },
    { id: "930000000000000002", name: "homework-help", category: null },
  ],
};

/** bot.ts for a set of commands, so the code viewer has something true to show. */
export function sourceFor(name: string, commands: string[]): Record<string, string> {
  const body = commands.map((command) => COMMANDS[command]?.source).filter(Boolean).join("\n\n");
  return {
    "bot.ts": `// ${name}: written by your builder. Ask it for changes, or edit here.
import { rollDice, pickQuestion, answerButtons, voteButtons, helpEmbed, RULES } from "./helpers.ts";
import manifest from "./commands.json";

export default {
  async command(event, ctx) {
${body}
  },

  async message(event, ctx) {
    if (event.message.mentionsBot) {
      await ctx.reply(\`Hi \${event.user.name}! Type / to see what I can do.\`);
    }
  },
};
`,
    "helpers.ts": `export function rollDice(sides: number, count = 1): number[] {
  return Array.from({ length: Math.min(count, 10) }, () => 1 + Math.floor(Math.random() * sides));
}

export const RULES = {
  title: "House rules",
  description: "1. Be kind\\n2. No spam\\n3. Keep it in the right channel\\n4. Have fun",
};
`,
    "commands.json": JSON.stringify({ commands: commands.map((command) => COMMANDS[command]?.spec).filter(Boolean) }, null, 2) + "\n",
  };
}

const MIN = 60_000;
function seedActivity(bot: string, commands: string[], now: number, count: number): { events: Activity[]; logs: LogLine[] } {
  const users = [{ id: "300000000000000001", name: "kit" }, { id: "300000000000000002", name: "ozzie" }, { id: "300000000000000003", name: "marlowe" }, ME];
  const events: Activity[] = [];
  const logs: LogLine[] = [];
  for (let index = 0; index < count; index++) {
    const at = now - index * 7 * MIN - (index % 3) * 41_000;
    const failed = index === 4;
    const name = commands[index % commands.length];
    const id = `${bot}-ev-${index}`;
    events.push({ id, at, version: 1, kind: "command", name, user: users[index % users.length], channelName: "dice-tower", ok: !failed, wallMs: 18 + ((index * 37) % 140), reason: failed ? "code" : null, error: failed ? "TypeError: Cannot read properties of undefined (reading 'length')" : null });
    logs.push({ id: `${id}-log`, at: at + 5, level: failed ? "error" : "info", message: failed ? `/${name} failed: TypeError: Cannot read properties of undefined (reading 'length')` : `/${name} by ${users[index % users.length].name}`, eventId: id });
  }
  return { events, logs };
}

/**
 * What a bot saw in its channel and let be (`ignored`), among its uses: people chatting, a reaction, someone joining. Not
 * uses, so its "Last used" stays its latest command's.
 */
function withIgnored(entry: MockBot, now: number, channelName: string): MockBot {
  const [kit, ozzie, marlowe] = [{ id: "300000000000000001", name: "kit" }, { id: "300000000000000002", name: "ozzie" }, { id: "300000000000000003", name: "marlowe" }];
  const seen = (index: number, at: number, kind: string, user: { id: string; name: string }, name: string | null = null): Activity => ({
    id: `${entry.bot.id}-seen-${index}`, at, version: entry.bot.releasedVersion, kind, name, user, channelName: kind === "member" ? null : channelName, ok: true, wallMs: 3, ignored: true, used: false,
  });
  const ignored = [seen(0, now - 2 * MIN, "message", ozzie), seen(1, now - 4 * MIN, "message", marlowe), seen(2, now - 11 * MIN, "reaction", kit, "add 🎲"), seen(3, now - 25 * MIN, "member", marlowe, "join")];
  entry.events = [...entry.events, ...ignored].sort((a, b) => b.at - a.at);
  return entry;
}

function seedBot(id: string, name: string, emoji: string, description: string, kind: Kind, versionCount: number, now: number, extra: Partial<StoredBot>): MockBot {
  const features = KIND_FEATURES[kind];
  const versions: MockVersion[] = Array.from({ length: versionCount }, (_, index) => {
    const commands = features.slice(0, Math.min(index + 1, features.length));
    // The oldest of several versions predates kept code.
    return { version: index + 1, createdAt: now - (versionCount - index) * 26 * 60 * MIN, commands, files: versionCount > 2 && index === 0 ? null : sourceFor(name, commands) };
  });
  const latest = versions.at(-1);
  const released = extra.releasedVersion ?? null;
  const activity = released ? seedActivity(id, latest?.commands ?? features, now, 14) : { events: [], logs: [] };
  return {
    bot: { id, name, description, avatarEmoji: emoji, status: "draft", releasedVersion: null, bindings: [], updatedAt: now - 3 * 60 * MIN, draftChanged: false, lastActivityAt: activity.events[0]?.at ?? null, app: null, ...extra },
    kind,
    commands: latest?.commands ?? [],
    files: latest?.files ?? sourceFor(name, latest?.commands ?? []),
    versions,
    testData: {},
    turns: versions.map((version, index) => ({
      user: index === 0 ? description : `Add a /${version.commands.at(-1)} command`,
      steps: [
        { name: "read", args: { path: "/bot/bot.ts" }, result: "ok" },
        { name: "edit", args: { path: "/bot/bot.ts" }, result: "ok" },
        { name: "check", args: {}, result: JSON.stringify({ ok: true, checks: 3 }) },
        { name: "preview", args: { kind: "command", command: version.commands.at(-1) }, result: JSON.stringify({ ok: true }) },
        { name: "save", args: {}, result: JSON.stringify({ ok: true, saved: true }) },
      ],
      reply: index === 0
        ? `${name} is ready to try. It has **/${version.commands[0]}** — ${COMMANDS[version.commands[0]].spec.description.toLowerCase()}.\n\nGive it a go on the right.`
        : `Done — I added **/${version.commands.at(-1)}**. Everything else works as before.`,
      at: version.createdAt - 30_000,
    })),
    ...activity,
  };
}

/** A picture for an own app's bot, as Discord would serve it. */
export const PEBBLE_PICTURE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#3b82a0"/><ellipse cx="32" cy="38" rx="20" ry="14" fill="#d9dde3"/><ellipse cx="25" cy="33" rx="7" ry="3.5" fill="#fff" opacity=".7"/></svg>',
)}`;

type SeedApp = { id: string; name: string; picture: string | null; status: DiscordApp["status"]; statusDetail?: string };

/** One of the person's Discord apps, connected (`botId`: the bot it runs, if any). */
function seedApp(now: number, app: SeedApp, botId: string | null): MockApp {
  const discordApp: DiscordApp = {
    id: app.id, botUserId: app.id, name: app.name, avatarUrl: app.picture, bannerUrl: null, description: "", activity: null, presenceStatus: "online", activityType: "custom", activityUrl: null,
    status: app.status, statusDetail: app.statusDetail ?? null, botId, messageContent: false,
    interactionsUrl: `${window.location.origin}/interactions/${app.id}`,
    installUrl: `https://discord.com/oauth2/authorize?client_id=${app.id}&scope=bot+applications.commands&permissions=274877992000&integration_type=0`,
    portalUrl: `https://discord.com/developers/applications/${app.id}/bot`, ...oauthFields(app.id), createdAt: now - 26 * 60 * MIN, updatedAt: now - 60 * MIN,
    // `?mockUserInstall`: as if its live release had a command people add to their own account (Settings' More ways).
    ...(new URLSearchParams(window.location.search).has("mockUserInstall") ? { userInstallUrl: `https://discord.com/oauth2/authorize?client_id=${app.id}&integration_type=1&scope=applications.commands` } : {}),
  };
  return { app: discordApp, token: `${btoa(app.id).replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`, nameChanges: [] };
}

/**
 * A live bot on its own Discord app, in one channel. Its app is in no server unless `answering` (see `installs`):
 * then it's in that channel's server. One that can't answer was last used a while ago, before it stopped.
 */
function seedOwnApp(
  now: number,
  bot: { id: string; name: string; emoji: string; description: string; kind: Kind },
  app: SeedApp,
  binding: { guild: Guild; channelId: string; channelName: string },
  answering = false,
  // Versions after the first are newer than the live one: made, not published.
  versions = 1,
): { bot: MockBot; app: MockApp } {
  const entry = seedBot(bot.id, bot.name, bot.emoji, bot.description, bot.kind, versions, now, {
    status: "live", releasedVersion: 1,
    bindings: [{ guildId: binding.guild.id, guildName: binding.guild.name, channelId: binding.channelId, channelName: binding.channelName }],
    app: { id: app.id, name: app.name, avatarUrl: app.picture, status: app.status, oneScreenInstall: false },
  });
  const quiet = answering ? 0 : 20 * 60 * MIN;
  entry.events = entry.events.map((event) => ({ ...event, at: event.at - quiet, channelName: binding.channelName }));
  entry.logs = entry.logs.map((line) => ({ ...line, at: line.at - quiet }));
  entry.bot.lastActivityAt = entry.events[0]?.at ?? null;
  if (answering) seedInstalls({ ...readInstalls(), [app.id]: [binding.guild.id] });
  return { bot: entry, app: seedApp(now, app, bot.id) };
}

/** Which servers each own app's bot is in: the pretend Discord page adds to it (apps.ts), in localStorage. */
const INSTALLS = "camel-bots:mock:app-installs";
export function readInstalls(): Record<string, string[]> {
  try {
    return JSON.parse(window.localStorage.getItem(INSTALLS) ?? "{}") as Record<string, string[]>;
  } catch {
    return {};
  }
}
export function seedInstalls(installs: Record<string, string[]>) {
  try {
    window.localStorage.setItem(INSTALLS, JSON.stringify(installs));
  } catch {
    // Mock mode without storage: installs don't show.
  }
}

const COLORS = ["#3b82a0", "#c0392b", "#8e44ad", "#16a085", "#d35400", "#2c3e50"];
/** The picture Discord has for a made-up app: its initial on a colour. */
export function appPicture(id: string, name: string) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${COLORS[Math.abs(hash) % COLORS.length]}"/><text x="32" y="43" font-family="sans-serif" font-size="30" font-weight="700" fill="#fff" text-anchor="middle">${name.slice(0, 1)}</text></svg>`,
  )}`;
}

/** A Discord app connected before, running no bot. */
function freeApp(now: number, id: string, name: string, status: DiscordApp["status"] = "ready"): MockApp {
  const app: DiscordApp = {
    id, botUserId: id, name, avatarUrl: appPicture(id, name), bannerUrl: null, description: "", activity: null, presenceStatus: "online", activityType: "custom", activityUrl: null, status,
    statusDetail: status === "needs_token" ? "Discord stopped accepting its token. It may have been reset." : null, botId: null, messageContent: false,
    interactionsUrl: `${window.location.origin}/interactions/${id}`,
    installUrl: `https://discord.com/oauth2/authorize?client_id=${id}&scope=bot+applications.commands&permissions=274877992000&integration_type=0`,
    portalUrl: `https://discord.com/developers/applications/${id}/bot`, ...oauthFields(id), createdAt: now - 3 * 24 * 60 * MIN, updatedAt: now - 2 * 24 * 60 * MIN,
  };
  return { app, token: `${btoa(id).replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`, nameChanges: [] };
}

/** pebble, on its own Discord app, whose token Discord stopped accepting. */
const seedPebble = (now: number) =>
  seedOwnApp(
    now,
    { id: "bot_pebble", name: "pebble", emoji: "🪨", description: "Runs quick polls for our study group.", kind: "poll" },
    { id: "1300000000000000077", name: "Pebble", picture: PEBBLE_PICTURE, status: "needs_token", statusDetail: "Discord stopped accepting its token. It may have been reset." },
    { guild: GUILDS[2], channelId: "930000000000000001", channelName: "general" },
  );

/** penny's settings in `?mock=first-publish`: a welcome bot's. */
const PENNY_CONFIG: ConfigSchema = {
  welcome: { type: "text", scope: "guild", label: "Welcome message", default: "Hello!", multiline: true, max: 2000, description: "What penny says to each new member. {user} is their name." },
  tone: { type: "select", scope: "guild", label: "Tone", default: "friendly", choices: [{ label: "Friendly", value: "friendly" }, { label: "Formal", value: "formal" }] },
  rulesEvery: { type: "duration", scope: "guild", label: "Rules reminder every", default: 86_400_000, min: 60_000, max: 7 * 86_400_000 },
  cooldown: { type: "number", scope: "guild", label: "Cooldown (seconds)", default: 30, min: 0, max: 3600, description: "How long penny waits before welcoming the next person." },
  welcomeChannel: { type: "channel", label: "Welcome channel", default: "", channelTypes: ["text"], empty: "The server's system channel" },
};
/**
 * `?mock=seeded`: mochi (live, with a failed event), quizzy (paused) and penny (a draft). `?mock=needs-token` adds
 * pebble (above); `?mock=token-soon` too, its token refused 4 minutes after it was added; `?mock=app-deleted` too, its
 * app deleted on Discord, with four other apps (the deleted one doesn't count toward the limit). `?mock=problems` adds pebble,
 * nimbus, whose own app isn't in its server yet, and juniper, whose own app is turned off. `?mock=reach` and
 * `?mock=unheard` add nimbus answering on its own app, with a channel it can't see or one its owner wrote in that it
 * isn't added to. `?mock=apps` adds juniper on its own app, answering, and four apps no bot uses (Pebble, Sprocket
 * needing a new token, Biscuit, Waffles turned off): five of the MAX_APPS one account can have. `?mock=book-club` is `apps`
 * with mochi and juniper also in Book Club's #reading, a server Rowan doesn't manage, and juniper in Study Hall's
 * #general, where camel isn't. `?mock=looks`: mochi has a look (its uploaded picture is its picture in Camel too), and is
 * also in Cozy Corner's #general, where when it was added isn't known, and Book Club's #reading, where Discord took all
 * of its look but the name. `?mock=other-server`: someone else added mochi to their server (Night Owls) with its public
 * link. Its id sorts before mochi's own servers' (Dice Goblins, and Cozy Corner too here), as the bots list sends it,
 * and mochi's owner is refused its pages there (./index `pageViewer`). `?mock=other-server-only`: Night Owls is the
 * only server mochi is in.
 */
export function seedState(scenario: string | null): MockState {
  const now = Date.now();
  // A new start (not a tab that opened without one, like the pretend Discord page): no app is in any server yet.
  if (scenario) seedInstalls({});
  if (scenario === "empty" || scenario === "new") return { signedIn: scenario === "empty", bots: [], installed: [], seq: 1, apps: [] };
  const state = seeded(now);
  if (scenario === "pool") {
    const colors = ["#7b61d9", "#c2571a", "#2d7d46", "#2a7f86", "#a13a6e"];
    state.bots = [
      ["mochi", "🎲", "dice"], ["quizzy", "🧠", "trivia"], ["welcomer", "👋", "welcome"], ["pebble", "🪨", "dice"], ["remindy", "⏰", "welcome"],
    ].map(([name, emoji, kind], i) => seedBot(`bot_${name}`, name!, emoji!, "", kind as Kind, 1, now, {
      status: i === 4 ? "draft" : "live", avatarColor: colors[i],
      ...(i < 4 ? { releasedVersion: 1, bindings: [{ guildId: GUILDS[1].id, guildName: GUILDS[1].name, channelId: "920000000000000002", channelName: "dice-tower" }] } : {}),
    }));
    state.installed = [GUILDS[1].id];
    return state;
  }

  const add = ({ bot, app }: { bot: MockBot; app: MockApp }) => {
    state.bots.push(bot);
    state.apps.push(app);
  };
  if (scenario === "needs-token" || scenario === "problems") add(seedPebble(now));
  // `?mock=token-soon`: pebble's token stopped working 4 minutes after it was added (reset again, or posted somewhere).
  if (scenario === "token-soon") {
    const pebble = seedPebble(now);
    pebble.bot.bot.app = { ...pebble.bot.bot.app!, tokenLastedMinutes: 4 };
    add(pebble);
  }
  // `?mock=app-deleted`: pebble's app was deleted on Discord; four more apps.
  if (scenario === "app-deleted") {
    const pebble = seedPebble(now);
    const detail = "This Discord app was deleted on Discord (in the Developer Portal), so its bot can't come back under it.";
    pebble.app.app = { ...pebble.app.app, status: "deleted", statusDetail: detail };
    pebble.bot.bot.app = { ...pebble.bot.bot.app!, status: "deleted", messages: "not arriving", problem: detail };
    add(pebble);
    state.apps.push(
      freeApp(now, "1300000000000000101", "Marble"),
      freeApp(now, "1300000000000000102", "Lantern"),
      freeApp(now, "1300000000000000103", "Tinsel"),
      freeApp(now, "1300000000000000104", "Pinecone"),
    );
  }
  // `?mock=not-installed`: penny published, but in no channel yet.
  // `?mock=chatty`: mochi last used 2 hours ago, and since then people chatted in #dice-tower: 60 messages it didn't
  // reply to, more than a page of events.
  if (scenario === "chatty") {
    const mochi = state.bots.find((entry) => entry.bot.id === "bot_mochi")!;
    const people = [{ id: "300000000000000002", name: "ozzie" }, { id: "300000000000000003", name: "marlowe" }];
    const chat = Array.from({ length: 60 }, (_, index): Activity => ({
      id: `bot_mochi-chat-${index}`, at: now - 30_000 * (index + 1), version: 2, kind: "message", name: null, user: people[index % 2], channelName: "dice-tower", ok: true, wallMs: 3, ignored: true, used: false,
    }));
    const earlier = mochi.events.map((event) => ({ ...event, at: event.at - 120 * MIN }));
    mochi.events = [...chat, ...earlier];
    mochi.logs = mochi.logs.map((line) => ({ ...line, at: line.at - 120 * MIN }));
    mochi.bot.lastActivityAt = earlier.find((event) => !event.ignored)?.at ?? null;
  }
  // `?mock=first-publish`: seeded, and penny (never published) has settings, three of them changed while testing: a
  // welcome message written for real, and a rules reminder sped up to every minute and no cooldown, to test faster. Its
  // tone is left as it was. Its Publish card offers the three. `?mock=first-publish-voice`: the same, as a voice bot that
  // reads no channel, which Discord's install screen adds (and so publishes) in every channel, with no channel to pick.
  // `?mock=first-settings`: penny is live, in no channel, from a version with no settings; its saved code adds them,
  // with the same test values, so the bot page's Publish changes (and the live bar's Publish) offer them.
  if (scenario === "first-publish" || scenario === "first-publish-voice" || scenario === "first-settings") {
    const penny = state.bots.find((entry) => entry.bot.id === "bot_penny")!;
    if (scenario === "first-settings") penny.bot = { ...penny.bot, status: "live", releasedVersion: 1, draftChanged: true };
    penny.config = { liveSchemaless: scenario === "first-settings", schema: PENNY_CONFIG, test: { welcome: "Welcome to the Tavern, {user}! Grab a seat by the fire, read #rules before you post, then say hi in #introductions and pick your roles in #roles. Have fun!", rulesEvery: 60_000, cooldown: 0 } };
    if (scenario === "first-publish-voice") penny.nextSteps = { needsChannel: false, voice: { joinCommand: "/penny join", joinsByItself: false, names: ["penny"], addressedOnly: true, speaks: true } };
  }
  if (scenario === "not-installed") {
    const penny = state.bots.find((entry) => entry.bot.id === "bot_penny")!;
    penny.bot = { ...penny.bot, status: "live", releasedVersion: 1 };
  }
  // `?mock=dm-chat`: penny published, in no channel yet, and it chats in DMs with camelBot (its manifest's `dmChat`).
  if (scenario === "dm-chat") {
    const penny = state.bots.find((entry) => entry.bot.id === "bot_penny")!;
    penny.bot = { ...penny.bot, status: "live", releasedVersion: 1, dmChat: true };
  }
  // `?mock=voice`: penny published in no channel, a voice bot whose code reads no channel (it needs no text channel).
  if (scenario === "voice") {
    const penny = state.bots.find((entry) => entry.bot.id === "bot_penny")!;
    penny.bot = { ...penny.bot, status: "live", releasedVersion: 1 };
    penny.nextSteps = { needsChannel: false, voice: { joinCommand: "/penny join", joinsByItself: false, names: ["penny"], addressedOnly: true, speaks: true } };
  }
  // `?mock=voice-reads`: penny went into Dice Goblins as a voice bot (every channel, by the install), and its live code
  // reads messages now: its owner picks its channels there.
  if (scenario === "voice-reads") {
    const penny = state.bots.find((entry) => entry.bot.id === "bot_penny")!;
    penny.bot = { ...penny.bot, status: "live", releasedVersion: 1, bindings: [{ guildId: GUILDS[1].id, guildName: GUILDS[1].name, channelId: null, channelName: "a channel", allChannels: true, auto: true, pickChannels: true }] };
  }
  // Discord apps you connected before that run no bot: one (`free-app`), or MAX_APPS, the most there can be
  // (`apps-full`), the last of them needing a new token.
  if (scenario === "free-app") state.apps.push(freeApp(now, "1300000000000000101", "Marble"));
  // `?mock=dm-token`: camel-builder asked in a Discord DM for the token of penny's own app (`t1`), so its page,
  // /connect/t1, is where it goes.
  if (scenario === "dm-token") {
    state.tokenRequests = [{ id: "t1", purpose: "connect", bot: { id: "bot_penny", name: "penny" }, app: null, state: "pending", expiresAt: now + 86_400_000 }];
    state.dmTokenRequests = ["t1"];
  }
  if (scenario === "apps-full") {
    const names = ["Marble", "Lantern", "Tinsel", "Pinecone", "Thimble", "Kettle", "Acorn", "Teacup", "Bramble", "Saffron", "Tamarind", "Dandelion", "Pepper", "Quill", "Harbor", "Sprocket", "Velvet", "Nutmeg", "Willow", "Bobbin", "Compass", "Fennel", "Domino", "Gadget", "Clockwork"];
    names.slice(-MAX_APPS).forEach((name, index, all) => {
      state.apps.push(freeApp(now, `13000000000000001${String(index + 1).padStart(2, "0")}`, name, index === all.length - 1 ? "needs_token" : "ready"));
    });
  }
  if (scenario === "problems") {
    add(seedOwnApp(
      now,
      { id: "bot_nimbus", name: "nimbus", emoji: "☁️", description: "Says hello and answers pings in the tavern.", kind: "general" },
      { id: "1300000000000000088", name: "Nimbus", picture: null, status: "ready" },
      { guild: GUILDS[1], channelId: "920000000000000001", channelName: "tavern" },
    ));
    add(seedOwnApp(
      now,
      { id: "bot_juniper", name: "juniper", emoji: "🌿", description: "Welcomes people to Cozy Corner.", kind: "welcome" },
      // A picture that doesn't load: the emoji stands in.
      { id: "1300000000000000099", name: "Juniper", picture: "/mock-avatars/juniper.png", status: "disabled", statusDetail: "Discord turned this application off." },
      { guild: GUILDS[0], channelId: "910000000000000003", channelName: "memes" },
    ));
  }
  // nimbus on its own app, answering in Dice Goblins' #tavern: its role can't see #tavern (`reach`), or its owner wrote
  // in #off-topic, where it isn't added (`unheard`).
  if (scenario === "reach" || scenario === "unheard") {
    const nimbus = seedOwnApp(
      now,
      { id: "bot_nimbus", name: "nimbus", emoji: "☁️", description: "Says hello and answers pings in the tavern.", kind: "general" },
      { id: "1300000000000000088", name: "Nimbus", picture: null, status: "ready" },
      { guild: GUILDS[1], channelId: "920000000000000001", channelName: "tavern" },
      true,
    );
    nimbus.bot.reach = scenario === "reach"
      ? { blocked: [{ guildId: GUILDS[1].id, channelId: "920000000000000001", channelName: "tavern", missing: ["View Channel", "Send Messages", "Read Message History"] }], unheard: [], voice: [] }
      : { blocked: [], unheard: [{ guildId: GUILDS[1].id, channelId: "920000000000000003", channelName: "off-topic", lastAt: new Date(now - 5 * MIN).toISOString() }], voice: [] };
    add(nimbus);
  }
  // The activity scenario includes mochi on camelBot and juniper on its own app.
  if (scenario === "activity") {
    const juniper = seedOwnApp(
      now,
      { id: "bot_juniper", name: "juniper", emoji: "🌿", description: "Welcomes people to Cozy Corner.", kind: "welcome" },
      { id: "1300000000000000099", name: "Juniper", picture: null, status: "ready" },
      { guild: GUILDS[0], channelId: "910000000000000003", channelName: "memes" },
      true,
    );
    // As production says it, so the setup's values (and its screenshots) read as they will for owners.
    juniper.app.app.installRedirectUri = "https://bots.camelai.com/auth/install/callback";
    add(juniper);
  }
  if (scenario === "five-apps") {
    const entries: Array<[string, string, string, string, Kind, string, string]> = [
      ["bot_juniper", "juniper", "🌿", "Welcomes people to Cozy Corner.", "welcome", "1300000000000000091", "Juniper"],
      ["bot_nimbus", "nimbus", "☁️", "Says hello in the tavern.", "general", "1300000000000000092", "Nimbus"],
      ["bot_pebble", "pebble", "🪨", "Runs quick polls.", "poll", "1300000000000000093", "Pebble"],
      ["bot_sprocket", "sprocket", "⚙️", "Rolls dice for raids.", "dice", "1300000000000000094", "Sprocket"],
      ["bot_biscuit", "biscuit", "🍪", "Hosts trivia night.", "trivia", "1300000000000000095", "Biscuit"],
    ];
    for (const [id, name, emoji, description, kind, appId, appName] of entries) {
      add(seedOwnApp(
        now,
        { id, name, emoji, description, kind },
        { id: appId, name: appName, picture: null, status: "ready" },
        { guild: GUILDS[0], channelId: "910000000000000003", channelName: "memes" },
        true,
      ));
    }
  }
  if (scenario === "apps" || scenario === "book-club") {
    add(seedOwnApp(
      now,
      { id: "bot_juniper", name: "juniper", emoji: "🌿", description: "Welcomes people to Cozy Corner.", kind: "welcome" },
      { id: "1300000000000000099", name: "Juniper", picture: null, status: "ready" },
      { guild: GUILDS[0], channelId: "910000000000000003", channelName: "memes" },
      true,
      2,
    ));
    state.apps.push(
      seedApp(now, { id: "1300000000000000077", name: "Pebble", picture: PEBBLE_PICTURE, status: "ready" }, null),
      seedApp(now, { id: "1300000000000000066", name: "Sprocket", picture: null, status: "needs_token", statusDetail: "Discord stopped accepting its token." }, null),
      seedApp(now, { id: "1300000000000000055", name: "Biscuit", picture: null, status: "ready" }, null),
      seedApp(now, { id: "1300000000000000044", name: "Waffles", picture: null, status: "disabled", statusDetail: "Discord turned this application off." }, null),
    );
  }
  if (scenario === "book-club") {
    for (const entry of state.bots.filter((candidate) => ["bot_mochi", "bot_juniper"].includes(candidate.bot.id))) {
      entry.bot.bindings.push({ guildId: BOOK_CLUB.id, guildName: BOOK_CLUB.name, channelId: "950000000000000001", channelName: "reading" });
    }
    state.bots.find((entry) => entry.bot.id === "bot_juniper")!.bot.bindings.push({ guildId: GUILDS[2].id, guildName: GUILDS[2].name, channelId: "930000000000000001", channelName: "general" });
  }
  if (scenario === "looks") {
    const mochi = state.bots.find((entry) => entry.bot.id === "bot_mochi")!;
    // Its look's picture, uploaded: its picture in Camel too (one picture, as the server keeps it since #161).
    const picture = `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f0965a"/><stop offset="1" stop-color="#b4bed2"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><rect x="13" y="13" width="38" height="38" rx="5" fill="#faf8f0"/><g fill="#3c285a"><circle cx="22.5" cy="22.5" r="3"/><circle cx="41.5" cy="22.5" r="3"/><circle cx="32" cy="32" r="3"/><circle cx="22.5" cy="41.5" r="3"/><circle cx="41.5" cy="41.5" r="3"/></g></svg>`,
    )}`;
    mochi.profile = { displayName: "Mochi the Dice Goblin", bio: "Rolls dice for the table.", avatarUrl: picture, bannerUrl: null, updatedAt: new Date(now - 60 * MIN).toISOString() };
    mochi.bot.picture = picture;
    mochi.bot.bindings.push(
      { guildId: GUILDS[0].id, guildName: GUILDS[0].name, channelId: "910000000000000001", channelName: "general" },
      { guildId: BOOK_CLUB.id, guildName: BOOK_CLUB.name, channelId: "950000000000000001", channelName: "reading" },
    );
    state.looks = { [GUILDS[0].id]: { addedUnknown: true }, [BOOK_CLUB.id]: { nameRefused: true } };
  }
  if (scenario === "other-server" || scenario === "other-server-only") {
    const mochi = state.bots.find((entry) => entry.bot.id === "bot_mochi")!;
    const theirs = { guildId: NIGHT_OWLS.id, guildName: NIGHT_OWLS.name, channelId: "890000000000000002", channelName: "general", other: true as const };
    const cozy = { guildId: GUILDS[0].id, guildName: GUILDS[0].name, channelId: "910000000000000001", channelName: "general" };
    mochi.bot.bindings = scenario === "other-server" ? [theirs, ...mochi.bot.bindings, cozy] : [theirs];
    state.installed.push(NIGHT_OWLS.id);
  }
  return state;
}

function seeded(now: number): MockState {
  return {
    signedIn: true,
    installed: [],
    apps: [],
    seq: 10,
    bots: [
      withIgnored(
        seedBot("bot_mochi", "mochi", "🎲", "Rolls dice for our D&D group, with a button to roll again and stats for who's luckiest.", "dice", 2, now, {
          status: "live", releasedVersion: 2,
          bindings: [{ guildId: GUILDS[1].id, guildName: GUILDS[1].name, channelId: "920000000000000002", channelName: "dice-tower" }],
        }),
        now,
        "dice-tower",
      ),
      seedBot("bot_quizzy", "quizzy", "🧠", "Posts a trivia question when asked and keeps score.", "trivia", 3, now, {
        status: "paused", releasedVersion: 3,
        bindings: [{ guildId: GUILDS[0].id, guildName: GUILDS[0].name, channelId: "910000000000000002", channelName: "bot-playground" }],
      }),
      seedBot("bot_penny", "penny", "👋", "Welcomes new members and shows the rules.", "welcome", 1, now, { status: "draft" }),
    ],
  };
}

const KEY = "camel-bots:mock";

/** `?fast` (kept for the session) shortens every delay, for tests. */
export function fast(): boolean {
  try {
    return window.sessionStorage.getItem(`${KEY}:fast`) === "1";
  } catch {
    return false;
  }
}

export function load(): MockState {
  const params = new URLSearchParams(window.location.search);
  ME.sharedActivity = params.get("mockSharedActivity") !== "off";
  try {
    if (params.has("fast")) window.sessionStorage.setItem(`${KEY}:fast`, "1");
  } catch {
    // Tests run with storage on.
  }
  const state = loadState(params);
  const creator = params.get("mockCreator");
  if (creator && CREATOR_STATUSES.includes(creator as CreatorStatus)) { state.creatorStatus = creator as CreatorStatus; delete state.creator; save(state); }
  if (params.get("mockAnnouncement") === "creator") {
    state.creatorStatus = "offer"; delete state.creator;
    state.announcement = { id: CREATOR_ANNOUNCEMENT, actions: [] }; save(state);
  }
  // Activity setup fixtures. "secret" is a secret saved earlier for one-screen installs; "other", Activities on with a
  // redirect that isn't ours (https://127.0.0.1, as Discord's docs suggest) and no secret yet; "done-other", every step
  // done with that other redirect still the only one.
  if (params.get("mock") === "activity") {
    const progress = params.get("mockActivity") ?? "todo";
    const botApp = state.bots.find(entry => entry.bot.id === "bot_juniper")!.bot.app!;
    const doneOther = progress === "done-other";
    const complete = progress === "some" || progress === "done" || doneOther;
    const clientSecret = complete || progress === "secret";
    state.apps.find(entry => entry.app.id === botApp.id)!.app.clientSecret = clientSecret;
    botApp.oneScreenInstall = clientSecret;
    const redirected = (complete && !doneOther) || progress === "redirect";
    const other = progress === "other" || doneOther;
    botApp.activity = {
      on: redirected || progress === "on" || other,
      redirect: redirected ? "ours" : other ? "other" : "none", clientSecret, seen: progress === "done" || doneOther,
    };
    save(state);
  }
  // `?mockTerms=ask`: an account that hasn't agreed to the Terms as they are now, as every account made before them
  // (the dialog asks); `fail` and `changed`, the same, and its first I agree fails (mock/index.ts says how). `again`:
  // one that agreed to an earlier version (the dialog asks, and says what changed).
  const terms = params.get("mockTerms");
  if (terms === "ask" || terms === "fail" || terms === "changed" || terms === "again") {
    state.termsAgreed = false;
    state.termsChanged = terms === "again";
    save(state);
  }
  // `?mockAnnouncement=voice`: the voice bots announcement shows above the chat's message box.
  if (params.get("mockAnnouncement") === "voice") {
    state.announcement = { id: VOICE_ANNOUNCEMENT, actions: [] };
    save(state);
  }
  // The seeded chat shows penny, whose dashboard has only the generated Settings page and its start card.
  if (params.get("mockAnnouncement") === "dashboards" && state.announcement?.id !== DASHBOARDS_ANNOUNCEMENT) {
    state.announcement = { id: DASHBOARDS_ANNOUNCEMENT, actions: [] };
    save(state);
  }
  // `?mockAnnouncement=plans`: the one-time updated camelBot plans window for pre-rollout builders.
  if (params.get("mockAnnouncement") === "plans" && state.announcement?.id !== PLANS_ANNOUNCEMENT) {
    state.announcement = { id: PLANS_ANNOUNCEMENT, actions: [] };
    save(state);
  }
  // `?mockAnnouncement=invite`: the invite announcement, for an account with a live bot.
  if (params.get("mockAnnouncement") === "invite") {
    state.announcement = { id: INVITE_ANNOUNCEMENT, actions: [] };
    save(state);
  }
  // `?mockCommunity=shown` (or `holdout`): their first bot just went live, so they have the community card.
  const community = params.get("mockCommunity");
  if (community === "shown" || community === "holdout") {
    state.community = { bucket: community, botId: state.bots.find((entry) => entry.bot.releasedVersion !== null)?.bot.id ?? null, actions: [] };
    save(state);
  }
  // `?mockServers=none` (or `later`): they manage no server (until asked again); `fail`: the list fails once.
  const servers = params.get("mockServers");
  if (servers === "none" || servers === "later" || servers === "fail") {
    state.servers = servers;
    save(state);
  }
  if (params.get("mockServerCopy") === "gone") {
    state.copies = { ...state.copies, bot_mochi: GUILDS[2].id };
    save(state);
  }
  // `?mockSecrets`: mochi has two secrets, one from before hosts (none), which stops working once mochi has editors.
  const mochi = params.has("mockSecrets") ? state.bots.find((entry) => entry.bot.id === "bot_mochi") : undefined;
  if (mochi) {
    const at = new Date(Date.now() - 2 * 86_400_000).toISOString();
    mochi.secrets = { STRIPE_KEY: at, WEATHER_KEY: at };
    mochi.secretHosts = { STRIPE_KEY: ["api.stripe.com"] };
    // `&mockSecretsFrom=sam`: Sam set WEATHER_KEY back when Sam owned mochi (A→B→A): not the owner's own key.
    if (params.get("mockSecretsFrom") === "sam") mochi.secretSetBy = { WEATHER_KEY: "200000000000000002" };
    save(state);
  }
  // Receiving mochi when your own bot has its name (./sharing `mockTransfer=incoming…&mockTransferProblems=name_taken`):
  // quizzy is called mochi too, so the review's Rename yours has a bot to open.
  const sameName = params.get("mockTransfer")?.startsWith("incoming") && params.get("mockTransferProblems")?.split(",").includes("name_taken")
    ? state.bots.find((entry) => entry.bot.id === "bot_quizzy") : undefined;
  if (sameName) {
    sameName.bot.name = "mochi";
    save(state);
  }
  // `?mockDraft=changed`: mochi's draft has changes nobody published (its preview has a page no server has yet).
  const changed = params.get("mockDraft") === "changed" ? state.bots.find((entry) => entry.bot.id === "bot_mochi") : undefined;
  if (changed) {
    changed.bot.draftChanged = true;
    save(state);
  }
  return state;
}

function loadState(params: URLSearchParams): MockState {
  const scenario = params.get("mock");
  // Keep the window's once-shown rule on an ordinary reload, including the original seeded URL.
  const mockAnn = params.get("mockAnnouncement");
  if (mockAnn === "dashboards" || mockAnn === "plans") {
    const expected = mockAnn === "plans" ? PLANS_ANNOUNCEMENT : DASHBOARDS_ANNOUNCEMENT;
    try {
      const stored = JSON.parse(window.sessionStorage.getItem(KEY) ?? "null") as MockState | null;
      if (stored?.announcement?.id === expected) return stored;
    } catch {
      // Storage is off or corrupt: seed below.
    }
  }
  if (scenario) {
    const state = seedState(scenario);
    // `?mockTeam`: a reply from the camel team to a report, waiting in the chat; `?mockTeam=help`, to a help request.
    if (params.get("mockTeam") === "help")
      state.teamMessages = [{ id: "tm_mock2", text: "Thanks for the details! mochi's timer was the problem; it's fixed now. Try /mochi roll again.", report: { id: "HR-7KQ2", summary: "mochi stopped answering /mochi roll" }, at: new Date().toISOString() }];
    else if (params.has("mockTeam"))
      state.teamMessages = [{ id: "tm_mock1", text: "Thanks for the report! The test channel froze because of a bug on our side. It's fixed now; try /roll again.", report: { id: "Rp0rt1d2e3f4g5h6", summary: "The test channel stopped answering /roll" }, at: new Date().toISOString() }];
    save(state);
    return state;
  }
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Partial<MockState>;
      return { ...stored, apps: stored.apps ?? [] } as MockState;
    }
  } catch {
    // Storage is off or corrupt: start over.
  }
  const state = seedState(null);
  state.signedIn = false;
  return state;
}

/**
 * How many times some calls were made in this page, for tests (`window.mockCalls`): Discord's (appGuilds), a bot's
 * logs, the list of bots, and the server picker's events.
 */
export function countCall(name: string) {
  const calls = ((window as unknown as { mockCalls?: Record<string, number> }).mockCalls ??= {});
  calls[name] = (calls[name] ?? 0) + 1;
}

export function save(state: MockState) {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // The mock still works in memory.
  }
}

/** An own app's OAuth2 fields: no client secret yet. */
export function oauthFields(id: string) {
  return { clientSecret: false, oauthPortalUrl: `https://discord.com/developers/applications/${id}/oauth2`, installRedirectUri: `${window.location.origin}/auth/install/callback` };
}
