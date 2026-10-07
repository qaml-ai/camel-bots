import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { boundedJson, discordOwner, discordProvider } from "./auth-discord.ts";
import type { LoginChallenge } from "./auth-oidc.ts";
import {
  RoutingIdentity,
  Snowflake,
  BotAlias,
  EventSubscriptions,
} from "./discord-capabilities.ts";

export const GuildSelection = z
  .object({
    guildId: Snowflake,
    channelIds: z
      .array(Snowflake)
      .min(1)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length),
    defaultMessages: z.boolean(),
    alias: BotAlias.optional(),
    events: EventSubscriptions.optional(),
  })
  .strict();
export type GuildSelection = z.infer<typeof GuildSelection>;
export const GuildAuthorizationChallenge = z
  .object({
    purpose: z.literal("discord-guild"),
    challenge: z
      .object({
        state: z.string().min(1).max(200),
        nonce: z.string().min(1).max(200),
        verifier: z.string().min(1).max(200),
      })
      .strict(),
    owner: z.string().regex(/^discord-[a-f0-9]{64}$/),
    projectId: z.string().uuid(),
    sessionId: z.string().regex(/^[a-f0-9]{64}$/),
    identity: RoutingIdentity,
    selection: GuildSelection,
  })
  .strict();
export type GuildAuthorizationChallenge = z.infer<
  typeof GuildAuthorizationChallenge
>;
export interface DiscordGuildAuthorizationProvider {
  discover?(
    url: URL,
    challenge: LoginChallenge,
    owner: string,
  ): Promise<{ servers: { id: string; name: string }[]; expiresAt: number }>;
  begin(challenge: LoginChallenge): Promise<string>;
  // Returns only bounded proof lifetime. OAuth credentials and unrelated guilds
  // are discarded; the app supplies the captured identity/scope to the root.
  finish(
    url: URL,
    challenge: LoginChallenge,
    guildId: string,
    owner: string,
  ): Promise<{ expiresAt: number }>;
}
export function discordGuildAuthorizationProvider(
  options: { clientId: string; clientSecret: string; origin: string },
  request: typeof fetch = fetch,
): DiscordGuildAuthorizationProvider {
  discordProvider(options, request); // shared trusted confidential OAuth config
  const callback = options.origin + "/api/auth/callback";
  const discover: NonNullable<
    DiscordGuildAuthorizationProvider["discover"]
  > = async (url, challenge, owner) => {
    let grant:
      | {
          access_token: string;
          expires_in: number;
          scope: string;
          token_type: "Bearer";
        }
      | undefined;
    try {
      const state = url.searchParams.get("state") ?? "",
        code = url.searchParams.get("code") ?? "";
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
      grant = z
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
        scopes.length !== 2 ||
        !scopes.includes("identify") ||
        !scopes.includes("guilds")
      )
        throw Error();
      const get = (endpoint: string, limit = 16384) =>
        request(endpoint, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(10000),
          headers: { Authorization: "Bearer " + grant!.access_token },
        }).then((response) => boundedJson(response, limit));
      const human = z
        .object({ id: Snowflake, bot: z.boolean().optional() })
        .parse(await get("https://discord.com/api/v10/users/@me"));
      if (human.bot || discordOwner(human.id) !== owner) throw Error();
      const guilds = z
        .array(
          z.object({
            id: Snowflake,
            owner: z.boolean(),
            name: z.string().min(1).max(100).optional(),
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
      return {
        servers: guilds
          .filter(
            (item) => item.owner || (BigInt(item.permissions) & 40n) !== 0n,
          )
          .map((item) => ({ id: item.id, name: item.name ?? item.id })),
        expiresAt: Date.now() + Math.min(grant.expires_in * 1000, 5 * 60000),
      };
    } catch {
      throw Error(
        "Discord server authorization could not be verified. Start again.",
      );
    } finally {
      if (grant) grant.access_token = "";
      grant = undefined;
    }
  };
  return {
    async begin(challenge) {
      return (
        "https://discord.com/oauth2/authorize?" +
        new URLSearchParams({
          client_id: options.clientId,
          response_type: "code",
          scope: "identify guilds",
          redirect_uri: callback,
          state: challenge.state,
          prompt: "consent",
        })
      );
    },
    discover,
    async finish(url, challenge, guildId, owner) {
      Snowflake.parse(guildId);
      const result = await discover(url, challenge, owner);
      if (!result.servers.some((item) => item.id === guildId))
        throw Error(
          "Discord server authorization could not be verified. Start again.",
        );
      return { expiresAt: result.expiresAt };
    },
  };
}

// Called only after explicit platform approval; default app startup never asks
// Discord for these scopes or loads an additional secret.
export function configuredGuildAuthorizationProvider(origin: string) {
  return discordGuildAuthorizationProvider({
    origin,
    clientId: process.env.DISCORD_OAUTH_CLIENT_ID || "",
    clientSecret: process.env.DISCORD_OAUTH_CLIENT_SECRET || "",
  });
}
