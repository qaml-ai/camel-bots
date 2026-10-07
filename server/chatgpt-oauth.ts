import * as oidc from "openid-client";
import { z } from "zod";

export const chatgptScopes = ["read", "write", "deploy"] as const;
export type ChatGptScope = (typeof chatgptScopes)[number];
export const consentScopes = z
  .array(z.enum(chatgptScopes))
  .min(1)
  .max(3)
  .refine((value) => new Set(value).size === value.length);
export const identityScopes = ["openid", "email"] as const;
export type LinkChallenge = { state: string; nonce: string; verifier: string };
export type VerifiedIdentity = { issuer: string; subject: string };
// Providers perform authenticated introspection; never decode an unverified JWT.
export type TokenClaims = Record<string, unknown>;
export interface ChatGptOAuthProvider {
  issuer: string;
  begin(challenge: LinkChallenge): Promise<string>;
  finish(url: URL, challenge: LinkChallenge): Promise<VerifiedIdentity>;
  introspect(token: string): Promise<TokenClaims>;
}
export function trustedHttps(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw Error("ChatGPT OAuth requires operator-configured HTTPS URLs");
  return url;
}
export function newLinkChallenge(): LinkChallenge {
  return {
    state: oidc.randomState(),
    nonce: oidc.randomNonce(),
    verifier: oidc.randomPKCECodeVerifier(),
  };
}
export function createChatGptOAuthProvider(
  config: oidc.Configuration,
  options: { origin: string },
): ChatGptOAuthProvider {
  const origin = trustedHttps(options.origin);
  if (origin.origin !== options.origin)
    throw Error("Exact ChatGPT public origin required");
  const metadata = config.serverMetadata(),
    issuer = metadata.issuer;
  trustedHttps(issuer);
  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.jwks_uri,
    metadata.userinfo_endpoint,
    metadata.introspection_endpoint,
  ]) {
    if (!endpoint)
      throw Error(
        "ChatGPT provider requires OIDC, UserInfo and introspection endpoints",
      );
    trustedHttps(endpoint);
  }
  if (
    !metadata.code_challenge_methods_supported?.includes("S256") ||
    !metadata.response_types_supported?.includes("code") ||
    metadata.authorization_response_iss_parameter_supported !== true ||
    ![...identityScopes, ...chatgptScopes].every((scope) =>
      metadata.scopes_supported?.includes(scope),
    )
  )
    throw Error(
      "ChatGPT provider metadata lacks required PKCE, issuer identification or scopes",
    );
  config.timeout = 10;
  oidc.enableNonRepudiationChecks(config);
  const callback = options.origin + "/api/chatgpt/link/callback";
  return {
    issuer,
    async begin(challenge) {
      return oidc.buildAuthorizationUrl(config, {
        redirect_uri: callback,
        response_type: "code",
        scope: identityScopes.join(" "),
        state: challenge.state,
        nonce: challenge.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(
          challenge.verifier,
        ),
        code_challenge_method: "S256",
        prompt: "select_account",
      }).href;
    },
    async finish(url, challenge) {
      if (
        url.origin !== options.origin ||
        url.pathname !== "/api/chatgpt/link/callback" ||
        url.searchParams.getAll("iss").length !== 1 ||
        url.searchParams.get("iss") !== issuer
      )
        throw Error("Invalid account-link callback");
      const result = await oidc.authorizationCodeGrant(config, url, {
        expectedState: challenge.state,
        expectedNonce: challenge.nonce,
        pkceCodeVerifier: challenge.verifier,
        idTokenExpected: true,
      });
      const claims = result.claims();
      if (!claims || claims.iss !== issuer || typeof claims.sub !== "string")
        throw Error("Invalid account-link identity");
      const user = await oidc.fetchUserInfo(
        config,
        result.access_token,
        claims.sub,
      );
      if (
        typeof user.email !== "string" ||
        !user.email ||
        user.email_verified !== true
      )
        throw Error("Account linking requires a provider-verified email");
      // Tokens/email are discarded. Identity is the exact validated issuer+subject.
      return { issuer, subject: claims.sub };
    },
    async introspect(token) {
      return { ...(await oidc.tokenIntrospection(config, token)) };
    },
  };
}

export class ChatGptAuthError extends Error {
  constructor(
    public statusCode: 401 | 403,
    public authError: "invalid_token" | "insufficient_scope",
  ) {
    super(
      statusCode === 401
        ? "Link or reauthorize your Camel Bots account"
        : "Grant the required Camel Bots permission",
    );
  }
}
export function validateTokenClaims(
  claims: TokenClaims,
  options: {
    issuer: string;
    resource: string;
    clientIds: readonly string[];
    now?: number;
  },
) {
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  const audience = claims.aud;
  const scope = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  if (
    claims.active !== true ||
    claims.token_type !== "Bearer" ||
    claims.iss !== options.issuer ||
    !(
      audience === options.resource ||
      (Array.isArray(audience) &&
        audience.length === 1 &&
        audience[0] === options.resource)
    ) ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    claims.sub.length > 1024 ||
    typeof claims.client_id !== "string" ||
    !options.clientIds.includes(claims.client_id) ||
    !Number.isSafeInteger(claims.exp) ||
    Number(claims.exp) <= now ||
    !Number.isSafeInteger(claims.iat) ||
    Number(claims.iat) > now ||
    Number(claims.iat) < 0 ||
    !Number.isSafeInteger(claims.auth_time) ||
    Number(claims.auth_time) < 0 ||
    Number(claims.auth_time) > Number(claims.iat) ||
    Number(claims.exp) <= Number(claims.iat) ||
    Number(claims.exp) - Number(claims.iat) > 3600 ||
    (claims.nbf !== undefined &&
      (!Number.isSafeInteger(claims.nbf) || Number(claims.nbf) > now)) ||
    !scope.length ||
    scope.length > 5 ||
    new Set(scope).size !== scope.length ||
    scope.some(
      (s) => ![...chatgptScopes, ...identityScopes].includes(s as ChatGptScope),
    )
  )
    throw new ChatGptAuthError(401, "invalid_token");
  return {
    issuer: options.issuer,
    subject: claims.sub,
    issuedAt: Number(claims.auth_time),
    expiresAt: Number(claims.exp) * 1000,
    scopes: scope.filter((s): s is ChatGptScope =>
      chatgptScopes.includes(s as ChatGptScope),
    ),
  };
}
