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
