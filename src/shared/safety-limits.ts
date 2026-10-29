/**
 * A bot's safety limits, which its owner can raise for that bot alone (the web app's Settings → Safety limits;
 * PUT /api/bots/:id/safety-limits): the rate of its moderation and role actions (MANAGE_LIMITS.moderationPerMinute) and
 * each kind's limit in the moderation breaker (src/discord/breaker.ts), up to CEILING times the default, and whether a
 * moderation action past the rate waits for room instead of failing. Stored in bot_safety_limits with who set them and
 * when (migrations/137); the host reads them at the bot's first moderation action of an event. camel-builder can't
 * change them: only the owner, signed in. The watcher lists bots with raised ones (raised_safety_limits).
 *
 * No imports: the web app imports this file too, as `@shared/safety-limits` (web/vite.config.ts).
 */

/** The moderation breaker's kinds (breaker.ts DestructiveKind), in the order they are shown. */
export const SAFETY_KINDS = ["members", "channels", "roles", "expressions", "events", "messages", "joins", "voice", "ranks", "erlc"] as const;
export type SafetyKind = (typeof SAFETY_KINDS)[number];

export interface SafetyLimits {
  /** Moderation and role actions per minute. */
  moderationPerMinute: number;
  /** Past that rate, wait for room while the event has time, instead of failing at once. */
  queue: boolean;
  /** The breaker's limit for each kind, in its 10 minutes. */
  breaker: Record<SafetyKind, number>;
}

/** Everyone's limits, and every bot's until its owner raises them. */
export const SAFETY_DEFAULTS: SafetyLimits = Object.freeze({
  moderationPerMinute: 30,
  queue: false,
  breaker: Object.freeze({ members: 20, channels: 5, roles: 5, expressions: 10, events: 5, messages: 500, joins: 50, voice: 60, ranks: 60, erlc: 20 }),
});

/** The most an owner can raise a limit to: this many times its default. */
export const SAFETY_CEILING = 5;

/** What each limit counts, for the settings page and the ops tools. */
export const SAFETY_LABELS: Record<SafetyKind | "moderationPerMinute", string> = {
  moderationPerMinute: "moderation and role actions a minute",
  members: "members banned or kicked in 10 minutes",
  channels: "channels deleted in 10 minutes",
  roles: "roles deleted in 10 minutes",
  expressions: "emojis and stickers deleted in 10 minutes",
  events: "scheduled events deleted in 10 minutes",
  messages: "other people's messages deleted in 10 minutes",
  joins: "people added to servers in 10 minutes",
  voice: "members moved or disconnected in voice in 10 minutes",
  ranks: "Roblox group ranks changed in 10 minutes",
  erlc: "ER:LC bans, kicks and unbans in 10 minutes",
};

/** The values an owner can pick for a limit: its default and each multiple of it up to the ceiling. */
export const safetyChoices = (defaultValue: number): number[] => Array.from({ length: SAFETY_CEILING }, (_, i) => defaultValue * (i + 1));

/**
 * What is wrong with limits asked for, or null: each a whole number from its default to SAFETY_CEILING times it
 * (lowering one isn't offered: the defaults are everyone's floor).
 */
export function safetyLimitsProblem(limits: SafetyLimits): string | null {
  const check = (name: string, value: number, defaultValue: number) => {
    const most = defaultValue * SAFETY_CEILING;
    return Number.isInteger(value) && value >= defaultValue && value <= most ? null : `${name}: a whole number from ${defaultValue} to ${most}`;
  };
  return check("moderationPerMinute", limits.moderationPerMinute, SAFETY_DEFAULTS.moderationPerMinute)
    ?? SAFETY_KINDS.map(kind => check(`breaker.${kind}`, limits.breaker[kind], SAFETY_DEFAULTS.breaker[kind])).find(Boolean)
    ?? null;
}

/** Limits as stored (bot_safety_limits.limits) or sent: each missing or odd one is its default's. */
export function safetyLimitsFrom(value: unknown): SafetyLimits {
  const given = (value ?? {}) as { moderationPerMinute?: unknown; queue?: unknown; breaker?: Record<string, unknown> };
  const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : fallback);
  const breaker = {} as Record<SafetyKind, number>;
  for (const kind of SAFETY_KINDS) breaker[kind] = num(given.breaker?.[kind], SAFETY_DEFAULTS.breaker[kind]);
  return { moderationPerMinute: num(given.moderationPerMinute, SAFETY_DEFAULTS.moderationPerMinute), queue: given.queue === true, breaker };
}

/** Whether any limit differs from the defaults. */
export const safetyLimitsRaised = (limits: SafetyLimits): boolean =>
  limits.queue || limits.moderationPerMinute !== SAFETY_DEFAULTS.moderationPerMinute || SAFETY_KINDS.some(kind => limits.breaker[kind] !== SAFETY_DEFAULTS.breaker[kind]);

/** The limits that differ from the defaults, in a line: "90 moderation and role actions a minute (queued), 60 members banned…". */
export function raisedText(limits: SafetyLimits): string {
  const parts: string[] = [];
  if (limits.moderationPerMinute !== SAFETY_DEFAULTS.moderationPerMinute || limits.queue) {
    parts.push(`${limits.moderationPerMinute} ${SAFETY_LABELS.moderationPerMinute}${limits.queue ? " (queued past it)" : ""}`);
  }
  for (const kind of SAFETY_KINDS) if (limits.breaker[kind] !== SAFETY_DEFAULTS.breaker[kind]) parts.push(`${limits.breaker[kind]} ${SAFETY_LABELS[kind]}`);
  return parts.join(", ");
}
