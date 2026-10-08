/**
 * Adding the shared camel app to a server: one OAuth redirect with the `bot` and `applications.commands` scopes (plus
 * `identify` so we know who installed it), and the redirect handler that reads the guild that comes back.
 *
 * The bot's permissions are the minimum the host's actions need:
 * - VIEW_CHANNEL: see the bound channels (receive their messages; reply in them).
 * - SEND_MESSAGES: `ctx.reply` to messages and `ctx.discord.send`.
 * - SEND_MESSAGES_IN_THREADS: the same inside threads.
 * - EMBED_LINKS: without it Discord drops a bot's embeds.
 * - READ_MESSAGE_HISTORY: replying to a message (a message reference) and reacting to existing messages.
 * - ADD_REACTIONS: `ctx.discord.react` (adding a new emoji to a message).
 * Interaction responses (slash commands, buttons) need none of these. Nothing to manage, mention @everyone or roles,
 * or attach files.
 */

import { timingSafeEqual } from "node:crypto";
import type { Snowflake } from "../types.ts";
import { Permissions, isSnowflake } from "./api.ts";

export const BOT_PERMISSIONS =
  Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.SEND_MESSAGES_IN_THREADS | Permissions.EMBED_LINKS | Permissions.READ_MESSAGE_HISTORY | Permissions.ADD_REACTIONS;

export const INSTALL_SCOPES = ["bot", "applications.commands", "identify"] as const;

export function installUrl(options: {
  clientId: Snowflake;
  redirectUri: string;
  /** An unguessable value tied to the user's session (CSRF); checked by `readInstallRedirect`. */
  state: string;
  /** Preselect a server in Discord's picker. */
  guildId?: Snowflake;
  scopes?: readonly string[];
  permissions?: bigint;
}): string {
  if (options.state.length < 16) throw new Error("state must be an unguessable value of at least 16 characters");
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("scope", (options.scopes ?? INSTALL_SCOPES).join(" "));
  url.searchParams.set("permissions", String(options.permissions ?? BOT_PERMISSIONS));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("state", options.state);
  // Install to a server (not to the user).
  url.searchParams.set("integration_type", "0");
  if (options.guildId) {
    url.searchParams.set("guild_id", options.guildId);
    url.searchParams.set("disable_guild_select", "true");
  }
  return url.toString();
}

export type InstallRedirect =
  | { ok: true; code: string; guildId: Snowflake; permissions: bigint | null }
  | { ok: false; error: string };

function sameState(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Read the redirect Discord sends back (`?code&state&guild_id&permissions`, or `?error`). The `guild_id` here is only a
 * hint, since anyone can edit a URL: `completeInstall` takes the guild from Discord's token response instead.
 */
export function readInstallRedirect(url: URL | string, expectedState: string): InstallRedirect {
  const params = new URL(url).searchParams;
  const error = params.get("error");
  if (error) return { ok: false, error: error === "access_denied" ? "The install was cancelled." : `Discord said: ${params.get("error_description") ?? error}` };
  const state = params.get("state");
  if (!state || !sameState(state, expectedState)) return { ok: false, error: "This install link expired. Start again." };
  const code = params.get("code");
  const guildId = params.get("guild_id");
  if (!code || !isSnowflake(guildId)) return { ok: false, error: "Discord didn't say which server the bot was added to." };
  const permissions = params.get("permissions");
  return { ok: true, code, guildId, permissions: permissions && /^\d+$/.test(permissions) ? BigInt(permissions) : null };
}

/**
 * Exchange the code. With the `bot` scope, Discord's token response names the guild the bot joined, which is the one to
 * trust; with `identify`, the access token tells who installed it.
 */
export async function completeInstall(options: {
  clientId: Snowflake;
  clientSecret: string;
  redirectUri: string;
  code: string;
  /** The redirect's `guild_id`, which must match. */
  guildId: Snowflake;
  apiBase?: string;
  timeoutMs?: number;
}): Promise<{ guildId: Snowflake; guildName: string | null; installer: { id: Snowflake; name: string } | null }> {
  const base = (options.apiBase ?? "https://discord.com/api/v10").replace(/\/$/, "");
  const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const response = await fetch(`${base}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString("base64")}` },
    body: new URLSearchParams({ grant_type: "authorization_code", code: options.code, redirect_uri: options.redirectUri }),
    signal,
  });
  if (!response.ok) throw new Error(`Discord refused the install code (${response.status})`);
  const token = (await response.json()) as { access_token?: string; guild?: { id?: string; name?: string } };
  const guildId = token.guild?.id;
  if (!isSnowflake(guildId)) throw new Error("Discord's token response has no guild (was the bot scope requested?)");
  if (guildId !== options.guildId) throw new Error("the server in the redirect doesn't match the server the bot was added to");
  let installer: { id: Snowflake; name: string } | null = null;
  if (token.access_token) {
    const me = await fetch(`${base}/users/@me`, { headers: { authorization: `Bearer ${token.access_token}` }, signal });
    if (me.ok) {
      const user = (await me.json()) as { id: string; username: string; global_name?: string | null };
      installer = { id: user.id, name: user.global_name || user.username };
    }
  }
  return { guildId, guildName: token.guild?.name ?? null, installer };
}
