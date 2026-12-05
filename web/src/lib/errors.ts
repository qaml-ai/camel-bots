import { ApiError } from "@/api/types";
import { translate } from "@/i18n";

/** The server's error codes, in words people can act on. The server's own message is kept where it says more. */
const COPY: Record<string, (message: string) => string> = {
  unauthenticated: () => translate("You're signed out. Sign in again to keep going."),
  csrf: () => translate("That was blocked for safety. Reload the page and try again."),
  not_found: () => translate("That isn't here anymore. It may have been deleted."),
  invalid_request: (message) => translate("That didn't look right: {message}", { message }),
  conflict: (message) => translate("That clashes with something already there: {message}", { message }),
  draft_invalid: (message) => translate("Your bot's code has a problem, so it can't run yet. Ask the builder to fix it. ({message})", { message }),
  manifest_invalid: (message) => translate("Your bot's commands have a problem. Ask the builder to fix it. ({message})", { message }),
  not_a_manager: () => translate("You need Manage Server in that server. With Manage Channels, use /camel add in the channel instead."),
  app_not_installed: (message) => /bot's Discord app/.test(message) ? translate("Your bot's Discord app isn't in that server yet. Add it there first.")
    : /anymore/.test(message) ? translate("camel bots isn't in that server anymore. Install it there again.") : translate("camel bots isn't in that server yet. Install it there first."),
  // A server the test channel could copy, picked while the bot's app isn't in it (the picker lists it again with Add).
  not_added: (message) => {
    const server = /^The bot's Discord app isn't in (.+) yet\. Add it there first\.$/.exec(message)?.[1];
    return server ? translate("The bot's Discord app isn't in {server} yet. Add it there first.", { server }) : message;
  },
  apps_unavailable: () => translate("Using your own Discord app isn't switched on here yet."),
  app_unavailable: () => translate("That Discord app needs a new bot token first."),
  builder_unavailable: () => translate("The builder is taking a short break. Try again in a minute."),
  // camelRun's limit of agent setups (#311): ours, and the server's message says so, though it's a 503.
  agent_limit: (message) => message,
  // Discord refused or didn't answer: the server's message says what happened (a move that stands: "The bot moved…").
  discord: (message) => message,
  discord_error: (message) => message,
  discord_required: (message) => /^Sign in with Discord again/.test(message) ? translate("Sign in with Discord again to see your servers.") : message,
  // A banned bot: everything that would turn it back on, publish, share or add it (docs/operations/bans.md).
  bot_banned: () => translate("This bot is banned by the camelBots team, so it stays off."),
  discord_unavailable: () => translate("Discord didn't answer. Try again in a moment."),
  // Transfers of ownership on a server that hasn't its table yet (src/api/bot-transfers.ts): calm, it passes.
  transfers_unavailable: () => translate("Transfers aren't available right now. Try again later."),
  rate_limited: (message) => translate("Discord asked us to slow down. Try again in {time}.", { time: message.replace(/^Discord is rate limiting this; try again in\s*/, "") }),
  // A code that couldn't be emailed, or a server that sends no email: its own words, though it's a 5xx.
  email_send_failed: (message) => message,
  email_unavailable: (message) => message,
};

export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const copy = COPY[error.code];
    if (copy) return copy(error.message);
    if (error.status >= 500) return translate("Something went wrong on our side. Try again.");
    return error.message;
  }
  if (error instanceof TypeError) return translate("We couldn't reach camel bots. Check your connection and try again.");
  if (error instanceof Error) return error.message;
  // The chat client's errors are plain { code, message }.
  if (typeof error === "object" && error && "message" in error && typeof error.message === "string") {
    const code = "code" in error && typeof error.code === "string" ? error.code : "";
    return COPY[code]?.(error.message) ?? error.message;
  }
  return translate("Something went wrong. Try again.");
}

/**
 * Whether Discord's one screen can't add this bot yet (its own app has no client secret, or not our redirect), so its
 * page picks the channel instead.
 */
export function picksHere(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "needs_client_secret" || error.code === "needs_redirect");
}

/** What a failed Discord sign-in (`/?signinError=<code>`, the server's error code: src/api/api.ts) means. */
export function signinErrorText(code: string): string {
  if (code === "signin_cancelled") return translate("You cancelled on Discord. Sign in whenever you're ready.");
  if (code === "account_banned") return translate("This account can't use camelBots.");
  if (code === "discord_unavailable") return translate("Discord is having trouble right now. Try signing in again in a moment.");
  return translate("Signing in with Discord didn't finish. Try again.");
}
