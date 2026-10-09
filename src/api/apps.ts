import type { AppInspection, AppRecord } from "../discord/index.ts";
import { AppFlags, appInstallUrl } from "../discord/index.ts";

/** How the web API shows a bring-your-own Discord app (never its token: only that one is set). */

const cdn = "https://cdn.discordapp.com";
export const avatarUrl = (user: string, hash: string | null) => hash ? `${cdn}/avatars/${user}/${hash}.png?size=256` : null;
const bannerUrl = (user: string, hash: string | null) => hash ? `${cdn}/banners/${user}/${hash}.png?size=600` : null;
const hasContent = (flags: number) => (flags & (AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED)) !== 0;

export function appView(app: AppRecord, interactionsUrl: string) {
  return {
    id: app.applicationId, botUserId: app.botUserId, name: app.name,
    avatarUrl: avatarUrl(app.botUserId, app.avatar), bannerUrl: bannerUrl(app.botUserId, app.banner),
    description: app.description, activity: app.activity,
    status: app.status, statusDetail: app.statusDetail,
    botId: app.bot, messageContent: hasContent(app.flags), interactionsUrl,
    installUrl: appInstallUrl(app.applicationId),
    portalUrl: `https://discord.com/developers/applications/${app.applicationId}/bot`,
    clientSecret: app.hasClientSecret,
    oauthPortalUrl: `https://discord.com/developers/applications/${app.applicationId}/oauth2`,
    // The same service as the interactions endpoint.
    installRedirectUri: new URL("/auth/install/callback", interactionsUrl).toString(),
    createdAt: app.createdAt.toISOString(), updatedAt: app.updatedAt.toISOString(),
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
