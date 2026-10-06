// OAuth proof is verified by the trusted control server. Gateway independently
// verifies channel identity/permissions; generated code receives neither token.
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { boundedJson, discordOwner, discordProvider } from "./auth-discord.ts";
import type { LoginChallenge } from "./auth-oidc.ts";
const Snowflake = z.string().regex(/^\d{17,20}$/);
export const ChannelSelection = z
  .object({ guildId: Snowflake, channelId: Snowflake })
  .strict();
export type ChannelSelection = z.infer<typeof ChannelSelection>;
export function channelSelection(link: string): ChannelSelection {
  const url = new URL(link),
    match = url.pathname.match(
      /^\/channels\/(\d{17,20})\/(\d{17,20})(?:\/\d{17,20})?\/?$/,
    );
  if (
    url.origin !== "https://discord.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !match
  )
    throw Error("Use a Discord server channel link");
  return ChannelSelection.parse({ guildId: match[1], channelId: match[2] });
}
export interface DiscordEnrollmentProvider {
  begin(
    challenge: LoginChallenge,
    selection: ChannelSelection,
  ): Promise<string>;
  finish(
    url: URL,
    challenge: LoginChallenge,
    selection: ChannelSelection,
    owner: string,
  ): Promise<void>;
}
export function discordEnrollmentProvider(
  options: { clientId: string; clientSecret: string; origin: string },
  request: typeof fetch = fetch,
): DiscordEnrollmentProvider {
  discordProvider(options, request); // Same exact trusted config validation.
  const callback = options.origin + "/api/auth/callback";
  return {
    async begin(challenge, selection) {
      ChannelSelection.parse(selection);
      return (
        "https://discord.com/oauth2/authorize?" +
        new URLSearchParams({
          client_id: options.clientId,
          response_type: "code",
          scope: "identify guilds bot",
          permissions: "3072",
          guild_id: selection.guildId,
          disable_guild_select: "true",
          redirect_uri: callback,
          state: challenge.state,
          prompt: "consent",
        })
      );
    },
    async finish(url, challenge, selection, owner) {
      try {
        ChannelSelection.parse(selection);
        const state = url.searchParams.get("state") || "",
          code = url.searchParams.get("code") || "";
        if (
          url.origin !== options.origin ||
          url.pathname !== "/api/auth/callback" ||
          url.searchParams.has("error") ||
          url.searchParams.getAll("state").length !== 1 ||
          url.searchParams.getAll("code").length !== 1 ||
          !code ||
          code.length > 2048 ||
          /[\r\n\0]/.test(code) ||
          state.length !== challenge.state.length ||
          !timingSafeEqual(Buffer.from(state), Buffer.from(challenge.state))
        )
          throw Error();
        const grant = z
          .object({
            access_token: z
              .string()
              .min(1)
              .max(4096)
              .regex(/^[A-Za-z0-9._~+/=-]+$/),
            token_type: z.literal("Bearer"),
            scope: z.string().max(200),
            expires_in: z.number().int().positive(),
          })
          .parse(
            await boundedJson(
              await request("https://discord.com/api/oauth2/token", {
                method: "POST",
                redirect: "error",
                signal: AbortSignal.timeout(10000),
                headers: {
                  "Content-Type": "application/x-www-form-urlencoded",
                  Authorization:
                    "Basic " +
                    Buffer.from(
                      options.clientId + ":" + options.clientSecret,
                    ).toString("base64"),
                },
                body: new URLSearchParams({
                  grant_type: "authorization_code",
                  code,
                  redirect_uri: callback,
                }),
              }),
            ),
          );
        const scopes = grant.scope.split(" ");
        if (
          !scopes.includes("identify") ||
          !scopes.includes("guilds") ||
          scopes.some(
            (s) =>
              !["identify", "guilds", "bot", "applications.commands"].includes(
                s,
              ),
          )
        )
          throw Error();
        const get = (endpoint: string, limit = 16384) =>
          request(endpoint, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(10000),
            headers: { Authorization: "Bearer " + grant.access_token },
          }).then((r) => boundedJson(r, limit));
        const user = z
          .object({ id: Snowflake, bot: z.boolean().optional() })
          .parse(await get("https://discord.com/api/v10/users/@me"));
        if (user.bot || discordOwner(user.id) !== owner) throw Error();
        // Discord documents a maximum 200 guilds for a non-bot user. Do not trust
        // callback guild_id/permissions hints or fetch caller-provided URLs.
        const guilds = z
          .array(
            z.object({
              id: Snowflake,
              owner: z.boolean(),
              permissions: z.string().regex(/^\d{1,30}$/),
            }),
          )
          .max(200)
          .parse(
            await get(
              "https://discord.com/api/v10/users/@me/guilds?limit=200",
              128 * 1024,
            ),
          );
        const guild = guilds.find((g) => g.id === selection.guildId);
        if (
          !guild ||
          (!guild.owner && (BigInt(guild.permissions) & 40n) === 0n)
        )
          throw Error();
        // Tokens and unrelated guild/profile metadata leave no durable record.
      } catch {
        throw Error(
          "Discord server authorization could not be verified. Start again.",
        );
      }
    },
  };
}
export function configuredEnrollmentProvider(origin: string) {
  return discordEnrollmentProvider({
    origin,
    clientId: process.env.DISCORD_OAUTH_CLIENT_ID || "",
    clientSecret: process.env.DISCORD_OAUTH_CLIENT_SECRET || "",
  });
}
