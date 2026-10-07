import * as oidc from "openid-client";
import { createChatGptOAuthProvider, trustedHttps } from "./chatgpt-oauth.ts";
import type { ChatGptPluginOptions } from "./chatgpt-mcp.ts";

// Disabled unless explicitly configured. No fallback to Discord credentials,
// manual bearer grants, an existing camelRun app, or an invented client identity.
export async function configuredChatGptPlugin(
  origin: string,
): Promise<ChatGptPluginOptions | undefined> {
  if (process.env.CHATGPT_PLUGIN_ENABLED !== "true") return undefined;
  const issuer = process.env.CHATGPT_OAUTH_ISSUER,
    linkingClientId = process.env.CHATGPT_OAUTH_LINK_CLIENT_ID,
    linkingSecret = process.env.CHATGPT_OAUTH_LINK_CLIENT_SECRET,
    ids = process.env.CHATGPT_OAUTH_CLIENT_IDS;
  if (!issuer || !linkingClientId || !linkingSecret || !ids)
    throw Error(
      "ChatGPT OAuth provider and exact predefined clients must be configured",
    );
  trustedHttps(issuer);
  if (trustedHttps(origin).origin !== origin)
    throw Error("Exact ChatGPT public origin required");
  const clientIds = ids.split(",");
  if (clientIds.includes(linkingClientId))
    throw Error("Account-link and ChatGPT clients must be separate");
  const config = await oidc.discovery(
    new URL(issuer),
    linkingClientId,
    { client_secret: linkingSecret },
    oidc.ClientSecretPost(linkingSecret),
    { timeout: 10 },
  );
  if (config.serverMetadata().issuer !== issuer)
    throw Error("ChatGPT issuer metadata mismatch");
  return {
    provider: createChatGptOAuthProvider(config, { origin }),
    clientIds,
    publishedListingUrl: process.env.CHATGPT_PUBLISHED_LISTING_URL,
  };
}
