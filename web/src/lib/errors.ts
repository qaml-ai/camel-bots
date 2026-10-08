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
  not_a_manager: () => "You need the Manage Server permission in that server.",
  app_not_installed: () => "camel bots isn't in that server yet. Install it there first.",
  builder_unavailable: () => "The builder is taking a short break. Try again in a minute.",
};

export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const copy = COPY[error.code];
    if (copy) return copy(error.message);
    if (error.status >= 500) return "Something went wrong on our side. Try again.";
    return error.message;
  }
  if (error instanceof TypeError) return "We couldn't reach camel bots. Check your connection and try again.";
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/** What a failed Discord sign-in (`/?signinError=<code>`) means. */
export function signinErrorText(code: string): string {
  if (code === "access_denied") return "You cancelled on Discord. Sign in whenever you're ready.";
  return "Signing in with Discord didn't finish. Try again.";
}
