import { createHash } from "node:crypto";
import * as oidc from "openid-client";

export type LoginChallenge = {
  state: string;
  nonce: string;
  verifier: string;
};
export interface IdentityProvider {
  kind?: "oidc" | "discord";
  begin(challenge: LoginChallenge): Promise<string>;
  finish(url: URL, challenge: LoginChallenge): Promise<string>;
}
export function identityOwner(issuer: string, subject: string) {
  if (!subject || subject.length > 1024) throw Error("Invalid identity");
  return (
    "oidc-" +
    createHash("sha256")
      .update(JSON.stringify([issuer, subject]))
      .digest("hex")
  );
}
export function newChallenge(): LoginChallenge {
  return {
    state: oidc.randomState(),
    nonce: oidc.randomNonce(),
    verifier: oidc.randomPKCECodeVerifier(),
  };
}
function httpsUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw Error("OIDC requires trusted HTTPS configuration");
  return url;
}
// Configuration comes exclusively from the operator, never an HTTP request.
export function oidcProvider(
  config: oidc.Configuration,
  callback: string,
): IdentityProvider {
  const issuer = config.serverMetadata().issuer;
  httpsUrl(issuer);
  const redirect = httpsUrl(callback);
  if (redirect.pathname !== "/api/auth/callback" || redirect.search)
    throw Error("Invalid OIDC callback configuration");
  for (const endpoint of [
    config.serverMetadata().authorization_endpoint,
    config.serverMetadata().token_endpoint,
    config.serverMetadata().jwks_uri,
  ]) {
    if (!endpoint) throw Error("OIDC endpoint configuration missing");
    httpsUrl(endpoint);
  }
  config.timeout = 10;
  // Explicitly verify JWT signatures as well as issuer, audience, nonce and time.
  oidc.enableNonRepudiationChecks(config);
  return {
    kind: "oidc",
    async begin(challenge) {
      return oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirect.href,
        scope: "openid",
        state: challenge.state,
        nonce: challenge.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(
          challenge.verifier,
        ),
        code_challenge_method: "S256",
      }).href;
    },
    async finish(url, challenge) {
      if (url.origin !== redirect.origin || url.pathname !== redirect.pathname)
        throw Error("Invalid callback origin");
      const result = await oidc.authorizationCodeGrant(config, url, {
        expectedState: challenge.state,
        expectedNonce: challenge.nonce,
        pkceCodeVerifier: challenge.verifier,
        idTokenExpected: true,
      });
      const claims = result.claims();
      if (!claims || claims.iss !== issuer) throw Error("Invalid identity");
      // Discard access/refresh/ID tokens. Email and display names are not owners.
      return identityOwner(issuer, claims.sub);
    },
  };
}
export async function discoverIdentityProvider(origin: string) {
  const issuer = process.env.OIDC_ISSUER,
    clientId = process.env.OIDC_CLIENT_ID;
  if (!issuer || !clientId)
    throw Error("Public sign-in provider is not configured");
  httpsUrl(issuer);
  if (new URL(origin).origin !== origin)
    throw Error("Exact public origin required");
  const config = await oidc.discovery(
    new URL(issuer),
    clientId,
    process.env.OIDC_CLIENT_SECRET
      ? { client_secret: process.env.OIDC_CLIENT_SECRET }
      : {},
    process.env.OIDC_CLIENT_SECRET ? undefined : oidc.None(),
    { timeout: 10 },
  );
  return oidcProvider(config, origin + "/api/auth/callback");
}
