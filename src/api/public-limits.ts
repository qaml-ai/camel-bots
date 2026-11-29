import { APP_ERROR_PER_CLIENT } from "../ops/events.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { ClientLimit } from "./client-limit.ts";
import { FRONT_DOOR_PER_CLIENT } from "./front-door.ts";
import { tooMany } from "./http.ts";

export const PUBLIC_REQUEST_LIMITS = {
  activity_ip: { perMinute: 600, code: "activity_rate_limited", message: "Too many starts. Try again in a minute." },
  activity_instance: { perMinute: 120, code: "activity_rate_limited", message: "Too many starts in this Activity. Try again in a minute." },
  app_error: { perMinute: APP_ERROR_PER_CLIENT, code: "app_error_limited", message: "Too many at once. Try again in a minute." },
  front_door: { perMinute: FRONT_DOOR_PER_CLIENT, code: "front_door_limited", message: "Too many at once. Try again in a minute." },
} as const;
export type PublicLimitKind = keyof typeof PUBLIC_REQUEST_LIMITS;
export interface PublicRequestLimiter {
  take(kind: PublicLimitKind, key: string): Promise<void>;
}

/** Node's API lives for the process. Workers must inject the durable implementation instead. */
export class PublicApiLimits implements PublicRequestLimiter {
  readonly #limits: Record<PublicLimitKind, ClientLimit>;
  readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
    this.#limits = Object.fromEntries(Object.entries(PUBLIC_REQUEST_LIMITS).map(([kind, rule]) => [kind, new ClientLimit(rule.perMinute, now)])) as Record<PublicLimitKind, ClientLimit>;
  }
  async take(kind: PublicLimitKind, key: string): Promise<void> {
    if (this.#limits[kind].take(key)) return;
    const rule = PUBLIC_REQUEST_LIMITS[kind];
    limitHit(kind, null, null, rule.perMinute);
    throw tooMany(rule.code, rule.message, ClientLimit.retryAfter(this.now()));
  }
}

/** Both payloads contain only short enums and a scrubbed error string. */
export const TELEMETRY_BODY_BYTES = 2048;
