// Platform-owned OAuth identity only. Generated Workers get no HTTP client,
// OAuth tokens, email, guild permissions or platform Gateway credential.
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { IdentityProvider, LoginChallenge } from "./auth-oidc.ts";
import {
  SigninProviderFailure,
  type SigninFailureCategory,
} from "./auth-diagnostics.ts";

const authorize = "https://discord.com/oauth2/authorize";
const tokenEndpoint = "https://discord.com/api/oauth2/token";
const userEndpoint = "https://discord.com/api/v10/users/@me";
const Token = z.object({
  access_token: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[A-Za-z0-9._~+/=-]+$/),
  token_type: z.literal("Bearer"),
  expires_in: z.number().int().positive(),
  // The provider reports granted scopes as a space-delimited list. Existing
  // authorization may report additional grants; identity still requires
  // identify, and this flow uses only Current User then discards the token.
  // Accept ASCII spacing variation without accepting malformed scope tokens.
  scope: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[\x20\x21\x23-\x5B\x5D-\x7E]+$/)
    .refine((scope) => scope.trim().split(/ +/).includes("identify")),
});
function tokenSchemaCategory(
  input: unknown,
  issue: z.core.$ZodIssue,
): SigninFailureCategory {
  const fields = ["access_token", "token_type", "expires_in", "scope"] as const;
  const field =
    fields.find((name) => issue.path.length === 1 && issue.path[0] === name) ||
    "response";
  const object =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : undefined;
  const present =
    field === "response" || Boolean(object && Object.hasOwn(object, field));
  const value = field === "response" ? input : object?.[field];
  const type =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "array"
        : typeof value === "undefined" ||
            typeof value === "object" ||
            typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean"
          ? typeof value
          : "other";
  const codes = [
    "invalid_type",
    "invalid_value",
    "invalid_format",
    "too_small",
    "too_big",
  ] as const;
  const code = codes.find((name) => issue.code === name) || "invalid";
  // Only fixed enums leave this function; never issue.message/input/values.
  return `token-schema:${field}:${present ? "present" : "missing"}:${type}:${code}` as SigninFailureCategory;
}
const User = z.object({
  id: z.string().regex(/^\d{17,20}$/),
  bot: z.boolean().optional(),
});
export function discordOwner(id: string) {
  User.parse({ id });
  return (
    "discord-" +
    createHash("sha256")
      .update(JSON.stringify(["https://discord.com", id]))
      .digest("hex")
  );
}
export async function boundedJson(response: Response, limit = 16384) {
  if (
    !response.ok ||
    !/^application\/json(?:;|$)/i.test(
      response.headers.get("content-type") || "",
    ) ||
    !response.body
  )
    throw Error("Invalid provider response");
  const reader = response.body.getReader();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      bytes += result.value.length;
      if (bytes > limit) throw Error("Provider response limit");
      chunks.push(result.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}
export function discordProvider(
  options: { clientId: string; clientSecret: string; origin: string },
  request: typeof fetch = fetch,
): IdentityProvider {
  const origin = new URL(options.origin);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== options.origin ||
    !/^\d{17,20}$/.test(options.clientId) ||
    !options.clientSecret ||
    options.clientSecret.length > 4096 ||
    /[\r\n\0]/.test(options.clientSecret)
  )
    throw Error(
      "Discord login requires trusted HTTPS app configuration and a private OAuth client secret",
    );
  const callback = origin.origin + "/api/auth/callback";
  return {
    kind: "discord",
    async begin(challenge: LoginChallenge) {
      const url = new URL(authorize);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: options.clientId,
        scope: "identify",
        redirect_uri: callback,
        state: challenge.state,
        prompt: "consent",
      }).toString();
      // Discord's documented confidential code flow does not establish OIDC,
      // ID tokens, nonce or PKCE support; do not advertise those as verified.
      return url.href;
    },
    async finish(url, challenge) {
      let category: SigninFailureCategory = "callback-binding";
      try {
        const state = url.searchParams.get("state") || "",
          code = url.searchParams.get("code") || "";
        if (
          url.origin !== origin.origin ||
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
          throw Error("Invalid callback binding");
        category = "token-request";
        const tokenResponse = await request(tokenEndpoint, {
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
        });
        category = "token-response";
        const tokenJson = await boundedJson(tokenResponse);
        category = "token-schema";
        const parsed = Token.safeParse(tokenJson);
        if (!parsed.success) {
          category = tokenSchemaCategory(tokenJson, parsed.error.issues[0]);
          throw Error();
        }
        const grant = parsed.data;
        category = "user-request";
        const userResponse = await request(userEndpoint, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(10000),
          headers: { Authorization: "Bearer " + grant.access_token },
        });
        category = "user-response";
        const userJson = await boundedJson(userResponse);
        category = "user-schema";
        const user = User.parse(userJson);
        category = "human-account";
        if (user.bot) throw Error("Human account required");
        // Only verified user ID becomes account identity; other profile fields,
        // access/refresh tokens are discarded and never persisted or returned.
        return discordOwner(user.id);
      } catch {
        throw new SigninProviderFailure(category);
      }
    },
  };
}
export function configuredDiscordProvider(origin: string) {
  return discordProvider({
    clientId: process.env.DISCORD_OAUTH_CLIENT_ID || "",
    clientSecret: process.env.DISCORD_OAUTH_CLIENT_SECRET || "",
    origin,
  });
}
