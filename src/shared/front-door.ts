/**
 * What the front door (web/src/pages/discord/front-door.tsx, the signed-out page at `/`) counts: someone saw it, and
 * someone pressed its Sign in with Discord. The web app sends each (POST /api/front-door); the server keeps counts by
 * day (front_door_days), never who, for the ops tool front_door_daily.
 *
 * No imports: the web app imports this file too, as `@shared/front-door`.
 */
export const FRONT_DOOR_EVENTS = ["view", "sign_in"] as const;
export type FrontDoorEvent = (typeof FRONT_DOOR_EVENTS)[number];
