/**
 * The numbers in Camel's app rules (docs/operations/camel-app-rules.md): src/discord/camel-app-rules.ts enforces them,
 * and the create flow's app step and "See every difference" say them.
 *
 * No imports: the web app imports this file too, as `@shared/camel-app-rules` (web/vite.config.ts).
 */
export const CAMEL_APP_RULES = Object.freeze({
  dmUsedWithinDays: 7, dmPerHour: 20, dmPerDay: 100, ownerDmPerHour: 40, ownerDmPerDay: 200, kickBanPerHour: 10, kickBanPerDay: 30, allDmsPerHour: 200,
});
