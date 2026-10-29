/**
 * A server's scheduled events, its Events tab (ctx.discord.createScheduledEvent and the rest; the manifest's
 * `scheduledEvents` and `manageEvents`): options checked as Discord would take them, and its answers as bots see them.
 * src/discord/host.ts acts on them; src/app/preview.ts records them.
 */

import type { ScheduledEvent, ScheduledEventEdit, ScheduledEventOptions, Snowflake } from "../types.ts";
import { HostError, snowflake } from "./manage.ts";

export const EVENT_LIMITS = Object.freeze({
  name: 100,
  description: 1000,
  location: 100,
  /** An event at a location without an end lasts this long (Discord asks for an end there). */
  defaultMs: 60 * 60_000,
});

/** Discord's `status`es, and `entity_type`s. */
const STATUS = { 1: "scheduled", 2: "active", 3: "completed", 4: "canceled" } as const;
export const STATUS_CODES = { active: 2, completed: 3, canceled: 4 } as const;
export const EntityType = { STAGE: 1, VOICE: 2, EXTERNAL: 3 } as const;

/** A scheduled event in Discord's REST API, as far as this reads it. */
export interface RawScheduledEvent {
  id: Snowflake; guild_id: Snowflake; channel_id?: Snowflake | null; creator_id?: Snowflake | null; name: string; description?: string | null;
  scheduled_start_time: string; scheduled_end_time?: string | null; status: number; entity_type: number;
  entity_metadata?: { location?: string } | null; user_count?: number;
}

export const scheduledEvent = (raw: RawScheduledEvent, mine: boolean): ScheduledEvent => {
  const end = raw.scheduled_end_time ? Date.parse(raw.scheduled_end_time) : NaN;
  return {
    id: raw.id, guild: raw.guild_id, name: raw.name, description: raw.description || null, start: Date.parse(raw.scheduled_start_time) || 0,
    end: Number.isFinite(end) ? end : null, channel: raw.channel_id ?? null, location: raw.entity_metadata?.location ?? null,
    status: STATUS[raw.status as keyof typeof STATUS] ?? "scheduled", creator: raw.creator_id ?? null, interested: raw.user_count ?? 0,
    url: `https://discord.com/events/${raw.guild_id}/${raw.id}`, mine,
  };
};

const record = (value: unknown, name: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HostError(`${name} must be an object`);
  return value as Record<string, unknown>;
};

/** A time: epoch ms or an ISO time (the prelude sends a Date as one). */
const time = (value: unknown, name: string): number => {
  const at = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(at) || at <= 0) throw new HostError(`${name} must be a Date, an ISO time or epoch milliseconds`);
  return at;
};
const words = (value: unknown, name: string, max: number) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new HostError(`${name} must be 1-${max} characters`);
  return value.trim();
};

/** What createScheduledEvent and editScheduledEvent change, checked; `end` null clears it, `location` and `channel` move it. */
export interface CheckedEvent {
  guild?: Snowflake; name?: string; description?: string | null; start?: number; end?: number | null;
  channel?: Snowflake; location?: string; status?: keyof typeof STATUS_CODES;
}

/** An event's options (`create`: all it needs) or a change to one. */
export function checkScheduledEvent(value: ScheduledEventOptions | ScheduledEventEdit | unknown, create: boolean, now = Date.now()): CheckedEvent {
  const given = record(value, create ? "options" : "edit");
  const out: CheckedEvent = {};
  if (create && given.guild !== undefined && given.guild !== null) out.guild = snowflake(given.guild, "guild");
  if (create || given.name !== undefined) out.name = words(given.name, "name", EVENT_LIMITS.name);
  if (given.description !== undefined) out.description = given.description === null || given.description === "" ? null : words(given.description, "description", EVENT_LIMITS.description);
  if (create || given.start !== undefined) {
    out.start = time(given.start, "start");
    if (out.start <= now) throw new HostError("start must be in the future: Discord schedules events ahead");
  }
  if (given.end !== undefined && given.end !== null) out.end = time(given.end, "end");
  else if (given.end === null && !create) out.end = null;
  if (out.end && out.start && out.end <= out.start) throw new HostError("end must be after start");
  if (given.channel !== undefined && given.location !== undefined) throw new HostError("give a voice or stage channel, or a location, not both");
  if (given.channel !== undefined) out.channel = snowflake(given.channel, "channel");
  if (given.location !== undefined) out.location = words(given.location, "location", EVENT_LIMITS.location);
  if (create && !out.channel && !out.location) throw new HostError("give channel (a voice or stage channel of the server) or location (a place or a link)");
  if (create && out.location && !out.end) out.end = out.start! + EVENT_LIMITS.defaultMs;
  if (given.status !== undefined) {
    if (create) throw new HostError("a new event is scheduled: start, end or cancel it with editScheduledEvent's status");
    if (typeof given.status !== "string" || !(given.status in STATUS_CODES)) throw new HostError("status must be \"active\" (started), \"completed\" or \"canceled\"");
    out.status = given.status as CheckedEvent["status"];
  }
  if (!create && !Object.keys(out).length) throw new HostError("editScheduledEvent takes name, description, start, end, channel, location or status");
  return out;
}
