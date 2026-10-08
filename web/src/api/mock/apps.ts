import { followAppName, nameFromApp, uniqueName } from "@/lib/naming";
import type { Api } from "../contract";
import { ApiError, type AppCheck, type Bot, type DiscordApp } from "../types";
import { appPicture, countCall, GUILDS, readInstalls, seedInstalls, type MockApp, type MockBot, type MockState, save } from "./db";

/**
 * Bring your own Discord app, imitated: a pasted token stands for an application whose id is the token's first part
 * (as in real tokens: the bot's id in base64). A token with "reset" in it is one Discord no longer accepts. Adding the
 * bot to a server happens on a pretend Discord page in another tab, so it is shared through localStorage.
 */

const TOKEN = /^[A-Za-z0-9_-]{18,40}\.[A-Za-z0-9_-]{4,12}\.[A-Za-z0-9_-]{20,64}$/;
const NAMES = ["Sprocket", "Biscuit", "Nimbus", "Pickles", "Juniper", "Waffles"];
const MAX_APPS = 5;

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
  "apps" | "app" | "checkAppToken" | "connectApp" | "replaceAppToken" | "updateApp" | "refreshApp" | "enableMessageContent" | "appGuilds" | "appInstallUrl" | "disconnectApp" | "setBotApp"> {
  const clone = <T>(value: T): T => structuredClone(value);
  /** `?fail=switch`: the first switch of a bot's app fails as Discord refusing its commands would (a 502). */
  let failingSwitch = new URLSearchParams(window.location.search).get("fail") === "switch" ? 1 : 0;
  const get = (appId: string): MockApp => {
    const entry = state.apps.find((candidate) => candidate.app.id === appId);
    if (!entry) throw new ApiError(404, "not_found", "No such Discord application");
    return entry;
  };
  const ready = (entry: MockApp) => {
    if (entry.app.status !== "ready") throw new ApiError(409, "invalid_token", "This application needs a new bot token first.");
  };
  const summary = (app: DiscordApp): Bot["app"] => ({ id: app.id, name: app.name, avatarUrl: app.avatarUrl, status: app.status });
  const otherNames = (bot: MockBot) => state.bots.filter((other) => other !== bot).map((other) => other.bot.name);
  /**
   * Keep the bot's copy of its app's summary in step, and, after what may rename the app (`named`), its name, which
   * follows the app's (as on the server).
   */
  const sync = (entry: MockApp, { named = true } = {}) => {
    entry.app.updatedAt = Date.now();
    for (const bot of state.bots) {
      if (bot.bot.app?.id !== entry.app.id) continue;
      bot.bot.app = summary(entry.app);
      if (named) bot.bot.name = followAppName(bot.bot.name, entry.app.name, otherNames(bot));
    }
    save(state);
  };

  return {
    async apps() {
      await latency();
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
        id: found.id, botUserId: found.id, name: found.name, avatarUrl: found.picture ? appPicture(found.id, found.name) : null, bannerUrl: null, description: "", activity: null, status: "ready", statusDetail: null,
        botId: null, messageContent: false, interactionsUrl: `${window.location.origin}/interactions/${found.id}`,
        installUrl: `https://discord.com/oauth2/authorize?client_id=${found.id}&scope=bot+applications.commands&permissions=274877992000&integration_type=0`,
        portalUrl: `https://discord.com/developers/applications/${found.id}/bot`, createdAt: now, updatedAt: now,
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
      const entry = get(appId);
      ready(entry);
      if (patch.name !== undefined && patch.name !== entry.app.name) {
        const recent = entry.nameChanges.filter((at) => at > Date.now() - 3_600_000);
        if (recent.length >= 2) {
          const minutes = Math.ceil((recent[0] + 3_600_000 - Date.now()) / 60_000);
          throw new ApiError(429, "rate_limited", `Discord is limiting changes to this bot's profile (names can change about twice an hour). Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
        }
        if (patch.name.trim().length < 2) throw new ApiError(400, "discord", "Must be between 2 and 32 in length.");
        entry.nameChanges = [...recent, Date.now()];
        entry.app.name = patch.name.trim();
      }
      if (patch.avatar !== undefined && patch.avatar !== entry.app.avatarUrl) {
        const recent = (entry.pictureChanges ?? []).filter((at) => at > Date.now() - 3_600_000);
        if (recent.length >= 2) {
          const minutes = Math.ceil((recent[0] + 3_600_000 - Date.now()) / 60_000);
          throw new ApiError(429, "rate_limited", `Discord is limiting changes to this bot's profile (pictures can change about twice an hour). Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
        }
        entry.pictureChanges = [...recent, Date.now()];
        entry.app.avatarUrl = patch.avatar;
      }
      if (patch.banner !== undefined) entry.app.bannerUrl = patch.banner;
      if (patch.description !== undefined) entry.app.description = patch.description;
      if (patch.activity !== undefined) entry.app.activity = patch.activity?.trim() || null;
      sync(entry);
      return clone(entry.app);
    },
    async refreshApp(appId) {
      await latency();
      const entry = get(appId);
      ready(entry);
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
    async appGuilds(appId) {
      countCall("appGuilds");
      await latency();
      const ids = installs()[get(appId).app.id] ?? [];
      return GUILDS.filter((guild) => ids.includes(guild.id)).map((guild) => ({ id: guild.id, name: guild.name }));
    },
    async appInstallUrl(app, guildId) {
      return `/mock-discord/app-install?app=${encodeURIComponent(app.id)}&name=${encodeURIComponent(app.name)}${guildId ? `&guildId=${encodeURIComponent(guildId)}` : ""}`;
    },
    async disconnectApp(appId) {
      await latency();
      const entry = get(appId);
      if (entry.app.botId) throw new ApiError(409, "attached", "A bot runs under this application: move it back to the camel app first.");
      state.apps = state.apps.filter((candidate) => candidate !== entry);
      save(state);
    },
    async setBotApp(botId, appId) {
      await latency();
      if (failingSwitch > 0) {
        failingSwitch--;
        throw new ApiError(502, "discord", "Discord didn't take the bot's commands: Missing Access. Move it there again to retry.");
      }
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
      return clone(bot.bot);
    },
  };
}
