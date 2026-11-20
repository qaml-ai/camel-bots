import type { AppInspection, AppRecord } from "../discord/index.ts";
import { AppFlags, appInstallUrl } from "../discord/index.ts";

/** How the web API shows a bring-your-own Discord app (never its token: only that one is set). */

const cdn = "https://cdn.discordapp.com";
export const avatarUrl = (user: string, hash: string | null) => hash ? `${cdn}/avatars/${user}/${hash}.png?size=256` : null;
const bannerUrl = (user: string, hash: string | null) => hash ? `${cdn}/banners/${user}/${hash}.png?size=600` : null;
const hasContent = (flags: number) => (flags & (AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED)) !== 0;
const hasMembers = (flags: number) => (flags & (AppFlags.GATEWAY_GUILD_MEMBERS | AppFlags.GATEWAY_GUILD_MEMBERS_LIMITED)) !== 0;

/**
 * `permissions`: what its bot asks a server for (Bots.permissions), the basic ones by default. `userInstallUrl`: its
 * "Add to my apps" link, when its bot's release has a `userInstall` command (Bots.userInstallLink).
 */
export function appView(app: AppRecord, interactionsUrl: string, permissions?: bigint, userInstallUrl?: string | null) {
  return {
    id: app.applicationId, botUserId: app.botUserId, name: app.name,
    avatarUrl: avatarUrl(app.botUserId, app.avatar), bannerUrl: bannerUrl(app.botUserId, app.banner),
    description: app.description, activity: app.activity, presenceStatus: app.presenceStatus, activityType: app.activityType, activityUrl: app.activityUrl,
    status: app.status, statusDetail: app.statusDetail,
    botId: app.bot, messageContent: hasContent(app.flags), serverMembers: hasMembers(app.flags), interactionsUrl,
    installUrl: appInstallUrl(app.applicationId, undefined, permissions),
    ...(userInstallUrl ? { userInstallUrl } : {}),
    portalUrl: `https://discord.com/developers/applications/${app.applicationId}/bot`,
    clientSecret: app.hasClientSecret,
    oauthPortalUrl: `https://discord.com/developers/applications/${app.applicationId}/oauth2`,
    // The same service as the interactions endpoint.
    installRedirectUri: new URL("/auth/install/callback", interactionsUrl).toString(),
    createdAt: app.createdAt.toISOString(), updatedAt: app.updatedAt.toISOString(),
  };
}

/**
 * The owner's checklist for showing a bot's dashboard inside Discord (the Dashboard tab's "Show it in Discord"): Activities
 * is on (`entryPoint`: its entry point command exists), its Activity has signed someone in (`seen`: `activity_seen_at`,
 * which proves the URL mapping and redirect), and camelBots holds its client secret.
 */
export function activityChecklist(app: { entryPoint: string | null; seen: boolean; clientSecret: boolean }) {
  return { on: app.entryPoint !== null, seen: app.seen, clientSecret: app.clientSecret };
}

/** How long a connection may be reconnecting before it counts as a problem (its own retries usually take seconds). */
const RECONNECT_GRACE_MS = 2 * 60_000;

export interface AppHealth {
  messages: "arriving" | "connecting" | "not arriving";
  problem?: string;
  commandsProblem?: string;
  commandsFixUrl?: string;
}

/**
 * Whether an app's bot hears messages now, for its owner and camel-builder: `messages` (arriving, connecting or not
 * arriving) and, when they aren't arriving, `problem`, what is wrong and what to do, in words. Nothing once it recovers.
 * Then, apart, `commandsProblem` when its slash commands and buttons don't reach it (`AppRecord.commandsProblem`), with
 * `commandsFixUrl`, the Developer Portal page where its owner puts it right, when that is theirs to do.
 */
export function appHealth(app: Pick<AppRecord, "applicationId" | "name" | "status" | "statusDetail" | "gateway"> & Partial<Pick<AppRecord, "commandsProblem">>, now = Date.now()): AppHealth {
  const commands = app.status === "ready" && app.commandsProblem
    ? {
        commandsProblem: app.commandsProblem.detail,
        ...(app.commandsProblem.kind === "endpoint" ? { commandsFixUrl: `https://discord.com/developers/applications/${app.applicationId}/information` }
          : app.commandsProblem.kind === "code_grant" ? { commandsFixUrl: `https://discord.com/developers/applications/${app.applicationId}/bot` } : {}),
      }
    : {};
  return { ...messagesHealth(app, now), ...commands };
}

function messagesHealth(app: Pick<AppRecord, "applicationId" | "name" | "status" | "statusDetail" | "gateway">, now: number) {
  if (app.status === "needs_token") {
    return {
      messages: "not arriving" as const,
      problem: `Discord stopped accepting ${app.name}'s bot token (reset in the developer portal, or posted somewhere public), so the bot hears no messages and can't post; its slash commands still reach it. The person pastes a new token: request_bot_token with app ${app.applicationId}. If they deleted the app on Discord (it shows as this for a few minutes first), remove_app keeps the bot's code and versions; delete_bot erases them.`,
    };
  }
  if (app.status === "deleted") {
    return {
      messages: "not arriving" as const,
      problem: `${app.name} was deleted on Discord (in the Developer Portal), so its bot is offline and can't come back under it. The person removes it (remove_app, or Remove app on the bot's page), which frees its place among their apps; a bot it ran keeps its code and history and can move to Camel's app or another of their apps (switch_app).`,
    };
  }
  if (app.status === "disabled") return { messages: "not arriving" as const, problem: `${app.name} is disabled${app.statusDetail ? `: ${app.statusDetail}` : ""}.` };
  const gateway = app.gateway;
  if (!gateway) return { messages: "connecting" as const };
  if (gateway.state === "connected") return { messages: "arriving" as const };
  if (gateway.state === "reconnecting" && now - gateway.since.getTime() < RECONNECT_GRACE_MS) return { messages: "connecting" as const };
  return {
    messages: "not arriving" as const,
    problem: `${app.name} has been disconnected from Discord since ${gateway.since.toISOString()}${gateway.detail ? ` (${gateway.detail})` : ""}, so its bot hears no messages; camel bots keeps reconnecting it by itself.`,
  };
}

export function checkView(found: AppInspection, interactionsUrl: string, connected: boolean) {
  return {
    id: found.applicationId, botUserId: found.botUserId, name: found.name, appName: found.appName,
    avatarUrl: avatarUrl(found.botUserId, found.avatar), description: found.description,
    messageContent: found.messageContent, requiresCodeGrant: found.requiresCodeGrant,
    endpointElsewhere: found.interactionsEndpointUrl && found.interactionsEndpointUrl !== interactionsUrl ? found.interactionsEndpointUrl : null,
    guildCount: found.guildCount, connected,
  };
}
