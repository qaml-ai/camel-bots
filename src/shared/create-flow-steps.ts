/**
 * The create flow's steps (web/src/lib/create-flow.ts), in the order a new user meets them: what it does, how it shows
 * up, connect your own app (that path only), name and picture. The web app tells the server which step a user with no
 * bots yet reached (POST /api/me/create-flow), so a sign-up who leaves before making a bot shows where they stopped
 * (`scripts/ops.ts signups`, the watcher's funnel_drop). Bots made from an idea's link skip the flow.
 *
 * No imports: the web app imports this file too, as `@shared/create-flow-steps`.
 */
export const CREATE_FLOW_STEPS = ["describe", "app", "connect", "name"] as const;
export type CreateFlowStep = (typeof CREATE_FLOW_STEPS)[number];

/**
 * A start screen's slug (`/new?for=voice`: the first step made for a camelai.com page, web/src/lib/start-screens.ts),
 * and the add-on ids a link can start it with (`&add=embeds,purge`, 20 at most). The server's /new keeps them through
 * sign-in when they match, and records the slug with the steps; the web app shows only the screens and add-ons it has.
 */
export const START_SCREEN_SLUG = /^[a-z0-9-]{1,32}$/;
export const START_ADD_ONS = /^[a-z0-9-]{1,32}(?:,[a-z0-9-]{1,32}){0,19}$/;
