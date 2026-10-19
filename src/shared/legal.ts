/**
 * camelBot's Terms of Service and Privacy Policy, on camelai.com, and the Terms' version people agree to now (the date
 * it was published). People agree on the sign-in page (its button's sign-in carries `agree=<version>`), in the web
 * app's one-time dialog (POST /api/me/terms), with Allow on the MCP consent page (src/api/oauth.ts), or with I agree on
 * the card camelBot's DMs show first (src/app/builder-dm.ts): each is a terms_agreements row (src/api/terms.ts,
 * migrations/102_terms_agreements.sql). A new version here asks everyone again.
 *
 * No imports: the web app imports this file too, as `@shared/legal`.
 */
export const TERMS_URL = "https://camelai.com/bot/terms";
export const PRIVACY_URL = "https://camelai.com/bot/privacy";
export const TERMS_VERSION = "2026-10-19";
