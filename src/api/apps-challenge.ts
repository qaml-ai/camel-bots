/**
 * The app directory's domain verification token for bots.camelai.com, served at /.well-known/openai-apps-challenge
 * (src/api/api.ts). It is public (anyone can read it there), so it lives here rather than among the secrets; empty, the
 * path is a 404. Paste the token the developer dashboard shows when connecting the MCP server, and deploy.
 */
export const OPENAI_APPS_CHALLENGE = "S0tZha_M05qgpZEfmhx942N57LiyxnhakhSAMpzJfHU";
