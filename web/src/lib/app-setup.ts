import { ApiError, type DiscordApp } from "@/api/types";
import { errorText } from "./errors";

/**
 * Setting up your own Discord app (the guided setup, `OwnAppSetup`): what each check says once its token is connected,
 * and the common failures in words that say what to click. Pure, so it's tested without a browser.
 */

export const PORTAL = "https://discord.com/developers/applications";
/** The most Discord apps one account can connect (the server's MAX_APPS_PER_OWNER). */
export const MAX_APPS = 10;

/** `ok`: done; `todo`: one click away (here or on Discord); `warn`: it stops the bot working until it's fixed; `info`: nothing to do. */
export type CheckState = "ok" | "todo" | "warn" | "info";
/** What a check's button does: switch an intent on here, open a page of the app's on Discord, or add it to a server. */
export type CheckAction = "message-content" | "server-members" | "bot-page" | "invite";

export interface SetupCheck {
  id: "token" | "endpoint" | "code-grant" | "message-content" | "server-members" | "presence" | "servers";
  state: CheckState;
  title: string;
  detail: string;
  action?: CheckAction;
}

/**
 * What's set up on a connected app, in the order the Developer Portal shows it, then whether it's in a server.
 * `codeGrant`: its token check found Requires OAuth2 Code Grant on. `reads`: its bot reads ordinary messages (from what
 * it should do), so Message Content off is a warning, not a suggestion. `servers`: how many servers its bot is in;
 * undefined while that loads, or where it isn't asked (it's added from the bot's page later).
 */
export function setupChecks(app: Pick<DiscordApp, "name" | "messageContent" | "serverMembers">, { codeGrant = false, reads = false, servers }: { codeGrant?: boolean; reads?: boolean; servers?: number } = {}): SetupCheck[] {
  const checks: SetupCheck[] = [
    { id: "token", state: "ok", title: "Bot token", detail: "Discord accepted it. It's saved privately, never shown again." },
    { id: "endpoint", state: "ok", title: "Interactions Endpoint URL", detail: "Set for you, so its slash commands and buttons reach camel bots." },
    codeGrant
      ? { id: "code-grant", state: "warn", title: "Requires OAuth2 Code Grant", detail: `It's on, so adding ${app.name} to a server fails. Switch it off on the Bot page, then paste the token again.`, action: "bot-page" }
      : { id: "code-grant", state: "ok", title: "Requires OAuth2 Code Grant", detail: "Off, as it should be." },
    app.messageContent
      ? { id: "message-content", state: "ok", title: "Message Content Intent", detail: `On: ${app.name} can read what people write.` }
      : {
          id: "message-content", state: reads ? "warn" : "todo", title: "Message Content Intent", action: "message-content",
          detail: `Off: ${app.name} only sees messages that mention it, reply to it, or are DMs. ${reads ? "Yours reads what people write, so it needs this." : "A bot that chats needs it."}`,
        },
    app.serverMembers
      ? { id: "server-members", state: "ok", title: "Server Members Intent", detail: "On: it hears people join and leave." }
      : { id: "server-members", state: "todo", title: "Server Members Intent", detail: "Off: needed for welcomes, member counts and anything about people joining or leaving.", action: "server-members" },
    { id: "presence", state: "info", title: "Presence Intent", detail: "Only for a bot that reads members' statuses (vanity or status roles): switch it on then. camel bots asks Discord for presences only for such a bot." },
  ];
  if (servers !== undefined) {
    checks.push(
      servers > 0
        ? { id: "servers", state: "ok", title: "In a server", detail: `${app.name} is in ${servers === 1 ? "1 server" : `${servers} servers`}.` }
        : { id: "servers", state: "todo", title: "In a server", detail: `Add ${app.name} to a server you manage. It asks for the permissions its bot needs.`, action: "invite" },
    );
  }
  return checks;
}

/** How many checks are done, of those there is something to do for (Presence is information only). */
export function checksDone(checks: readonly SetupCheck[]): { done: number; of: number } {
  const counted = checks.filter((check) => check.state !== "info");
  return { done: counted.filter((check) => check.state === "ok").length, of: counted.length };
}

/**
 * Why checking or connecting a token failed, in words that say what to do. The token field shows Discord refusing a
 * token (`invalid_token`) itself; everything else comes here.
 */
export function setupErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return errorText(error);
  switch (error.code) {
    case "invalid_token":
      return "Discord didn't accept that token. On the Bot page, click Reset Token, then Copy, and paste it right away: Discord shows it only once.";
    case "not_owner":
      return "This app belongs to another Discord account. Sign in to camel bots with the account that made it, or add this account to the app's team (as an Admin or Developer) in the Developer Portal.";
    case "taken":
      return "Another camel bots account connected this app already. Sign in with that account, or make a new app for this one.";
    case "limit":
      return `You've connected ${MAX_APPS} Discord apps, the most one account can have. Remove one you don't use (a bot's Settings, next to its Discord app), then paste the token again.`;
    case "reserved":
      return "That's the token of Camel's own app, not one of yours. Copy the token from your app's Bot page.";
    case "endpoint":
      return `Discord didn't let camel bots set the app's Interactions Endpoint URL. On its General Information page, clear that field and Save Changes, then paste the token again. Discord said: ${error.message}`;
    case "apps_unavailable":
      return "Using your own Discord app isn't switched on here.";
    default:
      return errorText(error);
  }
}

/** Checking or connecting failed: Discord refusing the token as the token field says it, anything else saying what to click. */
export const setupFailed = (error: unknown): never => {
  if (error instanceof ApiError && error.code === "invalid_token") throw error;
  throw new Error(setupErrorText(error));
};

/** An app of yours on Discord's developer site: its Bot page, or its General Information page. */
export const portalPage = (appId: string, page: "bot" | "information" | "oauth2" = "bot") => `${PORTAL}/${appId}/${page}`;
