import { ApiError } from "@/api/types";

/** The server's error codes, in words people can act on. The server's own message is kept where it says more. */
const COPY: Record<string, (message: string) => string> = {
  unauthenticated: () => "You're signed out. Sign in again to keep going.",
  csrf: () => "That was blocked for safety. Reload the page and try again.",
  not_found: () => "That isn't here anymore. It may have been deleted.",
  invalid_request: (message) => `That didn't look right: ${message}`,
  conflict: (message) => `That clashes with something already there: ${message}`,
  draft_invalid: (message) => `Your bot's code has a problem, so it can't run yet. Ask the builder to fix it. (${message})`,
  manifest_invalid: (message) => `Your bot's commands have a problem. Ask the builder to fix it. (${message})`,
  not_a_manager: () => "You need Manage Server in that server. With Manage Channels, use /camel add in the channel instead.",
  app_not_installed: (message) => /bot's Discord app/.test(message) ? "Your bot's Discord app isn't in that server yet. Add it there first."
    : /anymore/.test(message) ? "camel bots isn't in that server anymore. Install it there again." : "camel bots isn't in that server yet. Install it there first.",
  apps_unavailable: () => "Using your own Discord app isn't switched on here yet.",
  app_unavailable: () => "That Discord app needs a new bot token first.",
  builder_unavailable: () => "The builder is taking a short break. Try again in a minute.",
  // camelRun's limit of agent setups (#311): ours, and the server's message says so, though it's a 503.
  agent_limit: (message) => message,
  // Discord refused or didn't answer: the server's message says what happened (a move that stands: "The bot moved…").
  discord: (message) => message,
  discord_error: (message) => message,
  discord_unavailable: () => "Discord didn't answer. Try again in a moment.",
  rate_limited: (message) => `${message.replace(/^Discord is rate limiting this; try again in/, "Discord asked us to slow down. Try again in")}.`,
  // A code that couldn't be emailed, or a server that sends no email: its own words, though it's a 5xx.
  email_send_failed: (message) => message,
  email_unavailable: (message) => message,
};

export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const copy = COPY[error.code];
    if (copy) return copy(error.message);
    if (error.status >= 500) return "Something went wrong on our side. Try again.";
    return error.message;
  }
  if (error instanceof TypeError) return "We couldn't reach camel bots. Check your connection and try again.";
  if (error instanceof Error) return error.message;
  // The chat client's errors are plain { code, message }.
  if (typeof error === "object" && error && "message" in error && typeof error.message === "string") {
    const code = "code" in error && typeof error.code === "string" ? error.code : "";
    return COPY[code]?.(error.message) ?? error.message;
  }
  return "Something went wrong. Try again.";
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
  if (code === "signin_cancelled") return "You cancelled on Discord. Sign in whenever you're ready.";
  return "Signing in with Discord didn't finish. Try again.";
}
