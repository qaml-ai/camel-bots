import { newNameRefusal } from "@shared/known-names";
import { MAX_APPS } from "@/lib/app-setup";
import { followAppName, nameFromApp, uniqueName } from "@/lib/naming";
import { aboutMeFits, aboutMeTooLong, ownAboutMe } from "@shared/made-with";
import type { Api } from "../contract";
import { ApiError, type AppCheck, type DiscordApp } from "../types";
import { appPicture, botView, countCall, fitsRequest, GUILDS, oauthFields, readInstalls, seedInstalls, type MockApp, type MockBot, type MockState, save } from "./db";

/** The mock servers' member counts (an app's server list): one small, the rest large. */
const MEMBER_COUNTS: Record<string, number> = { "900000000000000001": 12 };

/**
 * Bring your own Discord app, imitated: a pasted token stands for an application whose id is the token's first part
 * (as in real tokens: the bot's id in base64). A token with "reset" in it is one Discord no longer accepts. Adding the
 * bot to a server happens on a pretend Discord page in another tab, so it is shared through localStorage.
 */

const TOKEN = /^[A-Za-z0-9_-]{18,40}\.[A-Za-z0-9_-]{4,12}\.[A-Za-z0-9_-]{20,64}$/;
const NAMES = ["Sprocket", "Biscuit", "Nimbus", "Pickles", "Juniper", "Waffles"];

function hash(text: string) {
  let value = 0;
  for (const char of text) value = (value * 31 + char.charCodeAt(0)) | 0;
  return Math.abs(value);
}

/**
 * What the mock "Discord" says a token is. With "grant" in it, its app has Requires OAuth2 Code Grant on (so adding it
 * to servers wouldn't work); with "elsewhere", its Interactions Endpoint URL points to another service; with
 * "nopicture", it has no picture yet, as a new app doesn't.
 */
function lookup(raw: string): { token: string; id: string; name: string; codeGrant: boolean; elsewhere: boolean; picture: boolean } {
  const token = raw.trim().replace(/^Bot\s+/i, "");
  if (!TOKEN.test(token)) throw new ApiError(400, "invalid_token", "That doesn't look like a bot token. Copy it from your application's Bot page (Reset Token shows a new one).");
  if (/reset/i.test(token)) throw new ApiError(400, "invalid_token", "Discord doesn't accept this token. It may have been reset: copy a new one from the Bot page.");
  let id: string;
  try {
    id = atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    id = "";
  }
  if (!/^\d{17,20}$/.test(id)) id = `13${String(hash(token.split(".")[0])).padStart(16, "0")}`.slice(0, 18);
  return { token, id, name: NAMES[hash(id) % NAMES.length], codeGrant: /grant/i.test(token), elsewhere: /elsewhere/i.test(token), picture: !/nopicture/i.test(token) };
}

/** A token for a made-up app, for the demo hint and the tests. */
export function exampleToken(id = "1300000000000000042") {
  return `${btoa(id).replace(/=+$/, "")}.GmOcK1.${"mockSecretPartOfTheTokenDoNotUse".slice(0, 30)}`;
}

const installs = readInstalls;

/** Whether an app's bot is in a server (added through the pretend Discord page). */
export function appInServer(appId: string, guildId: string): boolean {
  return installs()[appId]?.includes(guildId) ?? false;
}

/** The pretend Discord page calls this when you authorize the app in a server. */
export function mockInstallApp(appId: string, guildId: string) {
  const all = installs();
  all[appId] = [...new Set([...(all[appId] ?? []), guildId])];
  seedInstalls(all);
}

export function mockApps(state: MockState, latency: () => Promise<unknown>, find: (id: string) => MockBot): Pick<Api,
  "apps" | "app" | "checkAppToken" | "connectApp" | "replaceAppToken" | "updateApp" | "refreshApp" | "enableMessageContent" | "enableServerMembers" | "setAppClientSecret" | "appGuilds" | "appInstallUrl" | "disconnectApp" | "setBotApp"> {
  const clone = <T>(value: T): T => structuredClone(value);
  /**
   * `?fail=switch`: a bot's first switch of app moves it, then its new app doesn't take its commands, as when Discord
   * refuses them (a 502, and moving it there again retries); `?fail=switch-manifest`: the same, but its commands are
   * what the app can't take (a 422: moving it again won't help). Both in the server's words (src/api/bots.ts).
   */
  const params = new URLSearchParams(window.location.search);
  const failFlag = params.get("fail");
  /**
   * `?mockApps=off`: this server doesn't offer people's own apps (503 apps_unavailable); `=fail`: listing them fails,
   * until sessionStorage has `camel-bots:mock:apps-back` (a test's way of fixing the server, to try again).
   */
  const appsMode = params.get("mockApps");
  const appsBack = () => {
    try {
      return window.sessionStorage.getItem("camel-bots:mock:apps-back") === "1";
    } catch {
      return false;
    }
  };
  let failingSwitch: "discord" | "manifest" | null = failFlag === "switch" ? "discord" : failFlag === "switch-manifest" ? "manifest" : null;
  const get = (appId: string): MockApp => {
    const entry = state.apps.find((candidate) => candidate.app.id === appId);
    if (!entry) throw new ApiError(404, "not_found", "No such Discord application");
    return entry;
  };
  const ready = (entry: MockApp) => {
    if (entry.app.status !== "ready") throw new ApiError(409, "invalid_token", "This application needs a new bot token first.");
  };
  const summary = (app: DiscordApp) => ({ id: app.id, name: app.name, avatarUrl: app.avatarUrl, status: app.status, oneScreenInstall: app.clientSecret });
  const otherNames = (bot: MockBot) => state.bots.filter((other) => other !== bot).map((other) => other.bot.name);
  /**
   * Keep the bot's copy of its app's summary in step, and, after what may rename the app (`named`), its name, which
   * follows the app's (as on the server).
   */
  const sync = (entry: MockApp, { named = true } = {}) => {
    entry.app.updatedAt = Date.now();
    for (const bot of state.bots) {
      if (bot.bot.app?.id !== entry.app.id) continue;
      const { activity } = bot.bot.app;
      bot.bot.app = summary(entry.app);
      if (activity) bot.bot.app.activity = { ...activity, clientSecret: entry.app.clientSecret };
      if (named) bot.bot.name = followAppName(bot.bot.name, entry.app.name, otherNames(bot));
    }
    save(state);
  };

  return {
    async apps() {
      await latency();
      if (appsMode === "off") throw new ApiError(503, "apps_unavailable", "Bring-your-own Discord applications are not enabled on this server");
      if (appsMode === "fail" && !appsBack()) throw new ApiError(500, "internal", "Listing the Discord applications failed");
      return clone(state.apps.map((entry) => entry.app));
    },
    async app(appId) {
      await latency();
      return clone(get(appId).app);
    },
    async checkAppToken(token) {
      await latency();
      const found = lookup(token);
      const check: AppCheck = {
        id: found.id, botUserId: found.id, name: found.name, appName: found.name, avatarUrl: found.picture ? appPicture(found.id, found.name) : null, description: "",
        messageContent: false, requiresCodeGrant: found.codeGrant, endpointElsewhere: found.elsewhere && !state.apps.some((entry) => entry.app.id === found.id) ? "https://bots.example.com/discord/interactions" : null, guildCount: installs()[found.id]?.length ?? 0,
        connected: state.apps.some((entry) => entry.app.id === found.id),
      };
      return check;
    },
    async connectApp(token) {
      await latency();
      const found = lookup(token);
      const existing = state.apps.find((entry) => entry.app.id === found.id);
      if (existing) {
        existing.token = found.token;
        existing.app.status = "ready";
        existing.app.statusDetail = null;
        sync(existing);
        return clone(existing.app);
      }
      if (state.apps.length >= MAX_APPS) throw new ApiError(409, "limit", `You can connect at most ${MAX_APPS} Discord applications.`);
      const now = Date.now();
      const app: DiscordApp = {
        id: found.id, botUserId: found.id, name: found.name, avatarUrl: found.picture ? appPicture(found.id, found.name) : null, bannerUrl: null, description: "", activity: null, presenceStatus: "online", activityType: "custom", activityUrl: null, status: "ready", statusDetail: null,
        botId: null, messageContent: false, serverMembers: false, interactionsUrl: `${window.location.origin}/interactions/${found.id}`,
        installUrl: `https://discord.com/oauth2/authorize?client_id=${found.id}&scope=bot+applications.commands&permissions=274877992000&integration_type=0`,
        portalUrl: `https://discord.com/developers/applications/${found.id}/bot`, ...oauthFields(found.id), createdAt: now, updatedAt: now,
      };
      state.apps.unshift({ app, token: found.token, nameChanges: [] });
      save(state);
      return clone(app);
    },
    async replaceAppToken(appId, token) {
      await latency();
      get(appId);
      if (lookup(token).id !== appId) throw new ApiError(400, "invalid_token", "This token belongs to a different application.");
      return this.connectApp(token);
    },
    async updateApp(appId, patch) {
      await latency();
      fitsRequest(patch);
      const entry = get(appId);
      ready(entry);
      if (patch.name !== undefined && patch.name !== entry.app.name) {
        const recent = entry.nameChanges.filter((at) => at > Date.now() - 3_600_000);
        if (recent.length >= 2) {
          const minutes = Math.ceil((recent[0] + 3_600_000 - Date.now()) / 60_000);
          throw new ApiError(429, "rate_limited", `Discord is limiting changes to this bot's name (names can change about twice an hour). Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
        }
        if (patch.name.trim().length < 2) throw new ApiError(400, "discord", "Must be between 2 and 32 in length.");
        const known = newNameRefusal(patch.name, entry.app.name);
        if (known) throw new ApiError(400, "known_name", known.text);
        entry.nameChanges = [...recent, Date.now()];
        entry.app.name = patch.name.trim();
      }
      if (patch.avatar !== undefined && patch.avatar !== entry.app.avatarUrl) {
        const recent = (entry.pictureChanges ?? []).filter((at) => at > Date.now() - 3_600_000);
        if (recent.length >= 2) {
          const minutes = Math.ceil((recent[0] + 3_600_000 - Date.now()) / 60_000);
          throw new ApiError(429, "rate_limited", `Discord is limiting changes to this bot's picture. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
        }
        entry.pictureChanges = [...recent, Date.now()];
        entry.app.avatarUrl = patch.avatar;
      }
      if (patch.banner !== undefined) entry.app.bannerUrl = patch.banner;
      if (patch.description !== undefined) {
        const description = ownAboutMe(patch.description).trim();
        if (!aboutMeFits(description, "ownApp")) {
          throw new ApiError(400, "discord", aboutMeTooLong("ownApp", description));
        }
        entry.app.description = description;
      }
      if (patch.activity !== undefined) entry.app.activity = patch.activity?.trim() || null;
      if (patch.presenceStatus !== undefined) entry.app.presenceStatus = patch.presenceStatus;
      if (patch.activityType !== undefined) entry.app.activityType = patch.activityType;
      if (patch.activityUrl !== undefined || patch.activityType !== undefined) entry.app.activityUrl = entry.app.activityType === "streaming" ? (patch.activityUrl !== undefined ? patch.activityUrl : entry.app.activityUrl) : null;
      sync(entry);
      return clone(entry.app);
    },
    async refreshApp(appId) {
      await latency();
      const entry = get(appId);
      ready(entry);
      const activity = state.bots.find(b => b.bot.id === "bot_juniper" && b.bot.app?.id === appId)?.bot.app?.activity;
      if (activity && params.get("mock") === "activity") {
        // The owner changed the portal before coming back. "off" lets screenshots exercise a missed switch.
        activity.on = params.get("mockRefresh") !== "off";
        if (entry.app.clientSecret) activity.redirect = "ours";
      }
      sync(entry);
      return clone(entry.app);
    },
    async enableMessageContent(appId) {
      await latency();
      const entry = get(appId);
      ready(entry);
      entry.app.messageContent = true;
      sync(entry, { named: false });
      return clone(entry.app);
    },
    async enableServerMembers(appId) {
      await latency();
      const entry = get(appId);
      ready(entry);
      entry.app.serverMembers = true;
      sync(entry, { named: false });
      return clone(entry.app);
    },
    /** Only the call is counted. Its argument is never recorded. */
    async setAppClientSecret(appId, secret) {
      countCall("setAppClientSecret");
      await latency();
      const entry = get(appId);
      if (secret?.startsWith("offline")) throw new ApiError(503, "discord", "Discord is unavailable.");
      if (secret !== null && (secret.trim().length < 16 || secret.startsWith("wrong"))) {
        throw new ApiError(400, "invalid_secret", "Discord didn't accept that client secret for this app. Copy it again (or reset it) on the app's OAuth2 page.");
      }
      entry.app.clientSecret = secret !== null;
      sync(entry, { named: false });
      return clone(entry.app);
    },
    async appGuilds(appId) {
      countCall("appGuilds");
      await latency();
      const ids = installs()[get(appId).app.id] ?? [];
      // Member counts as Discord gives them: Cozy Corner is small enough for an unverified app's Activity (under 25).
      return GUILDS.filter((guild) => ids.includes(guild.id)).map((guild) => ({ id: guild.id, name: guild.name, memberCount: params.get("mockGuilds") === "big" ? 340 : MEMBER_COUNTS[guild.id] ?? 340 }));
    },
    async appInstallUrl(app, guildId) {
      return `/mock-discord/app-install?app=${encodeURIComponent(app.id)}&name=${encodeURIComponent(app.name)}${guildId ? `&guildId=${encodeURIComponent(guildId)}` : ""}`;
    },
    async disconnectApp(appId) {
      await latency();
      const entry = get(appId);
      // The bot it runs moves back to the camel app, in no server (as the server does).
      const user = entry.app.botId ? state.bots.find((candidate) => candidate.bot.id === entry.app.botId) : undefined;
      if (user) {
        user.bot.app = null;
        user.bot.bindings = [];
        user.bot.updatedAt = Date.now();
      }
      state.apps = state.apps.filter((candidate) => candidate !== entry);
      save(state);
    },
    async setBotApp(botId, appId) {
      await latency();
      const bot = find(botId);
      const previous = bot.bot.app ? state.apps.find((entry) => entry.app.id === bot.bot.app!.id) : undefined;
      if (appId) {
        const entry = get(appId);
        if (entry.app.botId && entry.app.botId !== botId) throw new ApiError(409, "conflict", "That Discord application already runs another bot. Move that one back first.");
        if (entry.app.status !== "ready") throw new ApiError(409, "app_unavailable", "That Discord application needs a new bot token first");
        if (previous && previous !== entry) previous.app.botId = null;
        entry.app.botId = botId;
        bot.bot.app = summary(entry.app);
        // Under its own app it takes the app's name.
        bot.bot.name = uniqueName(nameFromApp(entry.app.name), otherNames(bot));
      } else {
        if (previous) previous.app.botId = null;
        bot.bot.app = null;
      }
      bot.bot.updatedAt = Date.now();
      save(state);
      const failing = failingSwitch;
      failingSwitch = null;
      if (failing === "discord") throw new ApiError(502, "discord", "The bot moved, but its Discord app didn't take its commands. Discord said: Missing Access. Move it there again to retry.");
      if (failing === "manifest") throw new ApiError(422, "manifest_invalid", "The bot moved, but its Discord app didn't take its commands: commands[0] (Roll): the name must be 1-32 lowercase letters, digits, - or _");
      return botView(state, bot.bot);
    },
  };
}
