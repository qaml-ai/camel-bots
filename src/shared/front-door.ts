/**
 * The front door: bots.camelai.com/ signed out, which shows the sign-in page (web/src/pages/discord/signed-out.tsx).
 * Its views and its Sign in with Discord presses are counted by UTC day and source (POST /api/front-door, the
 * front_door_days table, the ops tool front_door_daily), never who, so a day's visit-to-sign-in rate can be read.
 *
 * A source says how the visit came, never which site or link: `ref`, with a link's source the server keeps (`?ref=`,
 * as the sales site's LOG IN); `referrer`, from another site's page (the browser says so); `direct`, neither (typed,
 * a bookmark, or an app such as Discord that sends no referrer); `retry`, back from a sign-in that didn't finish
 * (`?signinError=`), which isn't a new visit.
 *
 * No imports: the web app imports this file too, as `@shared/front-door`.
 */
export const FRONT_DOOR_EVENTS = ["view", "sign_in"] as const;
export type FrontDoorEvent = (typeof FRONT_DOOR_EVENTS)[number];
export const FRONT_DOOR_SOURCES = ["direct", "ref", "referrer", "retry"] as const;
export type FrontDoorSource = (typeof FRONT_DOOR_SOURCES)[number];
