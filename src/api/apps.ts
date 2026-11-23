import type { AppInspection, AppRecord } from "../discord/index.ts";
import { AppFlags, appInstallUrl } from "../discord/index.ts";
import type { BotUi } from "../shared/bot-ui.ts";
import type { PageTree } from "../shared/pages/tree.ts";
import { hasPageAt, sortPages } from "./pages.ts";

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
 * The owner's Activity checklist. A successful sign-in (`seen`) confirms the URL mapping.
 */
export function activityChecklist(app: { entryPoint: string | null; redirect: "ours" | "other" | "none" | null; clientSecret: boolean; seen: boolean }) {
  return { on: app.entryPoint !== null, redirect: app.redirect, clientSecret: app.clientSecret, seen: app.seen };
}

type Checklist = ReturnType<typeof activityChecklist>;
type ActivityApp = { id: string; name: string; activity: Checklist };

// Steps 2 and 3 of the setup window (in-discord/logic.ts). A sign-in also proves the redirect works.
const oauthReady = (a: Checklist) => a.clientSecret && (a.redirect === "ours" || a.redirect === "other" || a.seen);
export const activityCanOpen = (a: Checklist) => a.on && oauthReady(a);
export const activityDone = (a: Checklist) => `${[a.seen, a.on, oauthReady(a), a.seen].filter(Boolean).length} of 4`;
export const activitySetupUrl = (base: string, bot: string) => new URL(`/bots/${encodeURIComponent(bot)}?tab=dashboard&setup=discord`, base).toString();

/**
 * The first setup step not done, in the window's words (web/.../in-discord/setup.tsx), for camel-builder to pass on with
 * its exact portal page. `publicUrl`: where the URL mapping and the sign-in redirect point.
 */
export function activityNext({ id, name, activity: a }: ActivityApp, publicUrl: string, smallGuild?: string | null) {
  const portal = `https://discord.com/developers/applications/${id}`;
  const mapping = `${new URL(publicUrl).host}/activity`;
  const signIn = new URL("/auth/install/callback", publicUrl).toString();
  if (!a.on && !a.seen) return { step: 1, do: `In URL Mappings, paste ${mapping} into TARGET and press Save Changes. Then, in Settings, turn on Enable Activities and tick the iOS and Android boxes.`, url: `${portal}/embedded/url-mappings` };
  if (!a.on) return { step: 2, do: "Turn on Enable Activities, and tick the iOS and Android boxes.", url: `${portal}/embedded/settings` };
  // Only what's missing: resetting a saved secret would break one-screen Add to Discord until it's pasted again.
  // The window's order (the redirect, then the secret), one thing a sentence, the reassurance before the reset.
  const redirected = a.redirect === "ours" || a.redirect === "other";
  const addLink = `under Redirects, add camelBots' sign-in link, ${signIn}, and press Save Changes.`;
  const addSecret = `press Reset Secret. ${name} keeps running. Paste the new Client Secret into the setup window, not into the chat.`;
  if (!oauthReady(a)) return { step: 3, do: a.clientSecret ? `On Discord's OAuth2 page, ${addLink}` : redirected ? `On Discord's OAuth2 page, ${addSecret}` : `On Discord's OAuth2 page, ${addLink} Then ${addSecret}`, url: `${portal}/oauth2` };
  if (!a.seen) return { step: 4, do: `Try it in Discord, in a server with fewer than 25 members. Press the App Launcher next to the message box, pick ${name}, then Launch. No small server? Make a test server and add ${name} to it.`,
    url: smallGuild ? `https://discord.com/channels/${smallGuild}` : "https://discord.com/app" };
}

export function inDiscordBrief(bot: {
  id: string; app: ActivityApp | null; sharing?: { role: string; ownerName: string | null };
  bindings: { other?: boolean; guildId: string; channelId: string | null }[];
}, { live, ui, draft, publicUrl, sharedOn, smallGuild }: {
  live: readonly PageTree[]; ui?: BotUi; /** null: its draft couldn't be read */ draft: boolean | null; publicUrl: string; sharedOn: boolean; smallGuild?: string | null;
}) {
  const marked = live.find(page => page.activity);
  const member = !marked && sortPages(live).find(page => page.access === "member" && hasPageAt([page], ui, null, "member"));
  const page = {
    firstPage: marked ? `${marked.id} (marked <Page activity>)` : member ? `${member.id} (none marked: the first page a member may open)` : null,
    ...(!live.length ? { pages: draft === null ? "unknown: its draft couldn't be read just now" : draft ? "draft only: it opens once a version with a page is published" : "none: it needs a page first (work_on_bot)" } : {}),
  };
  if (!bot.app) {
    const channel = bot.bindings.find(binding => !binding.other && binding.channelId);
    return { opens: sharedOn && !!live.length, app: "camelBot", nothingToSetUp: true, ...page,
      ...(sharedOn ? { how: "Members press the App Launcher next to the message box, pick camelBot, then Launch." } : { camelBotOff: true }),
      ...(channel ? { tryUrl: `https://discord.com/channels/${channel.guildId}/${channel.channelId}` } : {}) };
  }
  const { activity: a, name } = bot.app;
  const ready = activityCanOpen(a);
  const next = activityNext(bot.app, publicUrl, smallGuild);
  return { opens: ready && !!live.length, app: name, done: activityDone(a),
    // Discord's rule, which we can't check per app: say it when big servers or members come up.
    unverified: `Until Discord verifies ${name}, only its owner, their app team and up to 50 testers can open it, and only in servers with fewer than 25 members. A bigger server's members can't open it yet. To open it for everyone, the owner verifies ${name} in the Developer Portal, under App Verification. Discord asks them to prove who they are.`,
    activities: a.on ? "on" : "off", clientSecret: a.clientSecret, redirect: a.redirect ?? "unknown", openedOnce: a.seen, ...page,
    ...(next ? { next } : {}),
    ...(ready && a.redirect === "other" ? { note: `One more thing. On Discord's OAuth2 page, add camelBots' sign-in link under Redirects too, and keep the link that's there. Then people can add ${name} to a server in one step.` } : {}),
    ...(bot.sharing?.role === "collaborator" ? { onlyOwner: `${bot.sharing.ownerName ?? "The bot's owner"} owns the app: only they can set this up.` }
      : { setupUrl: activitySetupUrl(publicUrl, bot.id) }) };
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
