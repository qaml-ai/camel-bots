/**
 * A bot's safety limits, which its owner and editors can raise for that bot alone (the web app's Settings → Safety limits;
 * PUT /api/bots/:id/safety-limits): the rate of its moderation and role actions (MANAGE_LIMITS.moderationPerMinute), up
 * to SAFETY_RATE_CEILING, each kind's limit in the moderation breaker (src/discord/breaker.ts), up to SAFETY_CEILING
 * times the default, and whether a moderation action past the rate waits for room instead of failing (on by default;
 * they can turn it off). Stored in bot_safety_limits with who set them and when (migrations/137); the host reads
 * them at the bot's first moderation action of an event. Only the signed-in owner and editors can change them.
 * camel-builder can't. The watcher lists bots with raised limits (raised_safety_limits).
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

/** The limits for every bot until its owner or an editor changes them. */
export const SAFETY_DEFAULTS: SafetyLimits = Object.freeze({
  moderationPerMinute: 120,
  queue: true,
  breaker: Object.freeze({ members: 20, channels: 5, roles: 5, expressions: 10, events: 5, messages: 500, joins: 50, voice: 60, ranks: 60, erlc: 20 }),
});

/** The highest breaker limit is this many times its default. */
export const SAFETY_CEILING = 5;

/**
 * The highest moderation rate per minute: bots on the shared camel app share one Discord rate
 * limit budget, so theirs is lower. A bot that moves to the shared app with more set is held to this (moderationRate).
 */
export const SAFETY_RATE_CEILING = Object.freeze({ sharedApp: 300, ownApp: 1000 });

/** The moderation rate's ceiling for a bot on its own Discord app, or on the shared one. */
export const safetyRateCeiling = (ownApp: boolean): number => (ownApp ? SAFETY_RATE_CEILING.ownApp : SAFETY_RATE_CEILING.sharedApp);

/**
 * A bot's moderation rate as it is used: what it has set, held to its app's ceiling now, and never below `floor` (the
 * default, or the node's limiter). A node limiter set above the app ceiling is kept: the effective rate can be the
 * floor when the floor is higher than the ceiling.
 */
export const moderationRate = (set: number, ownApp: boolean, floor = SAFETY_DEFAULTS.moderationPerMinute): number => {
  const ceiling = safetyRateCeiling(ownApp);
  const allowed = Math.min(ceiling, set);
  return Math.max(floor, allowed);
};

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

/** The values an owner can pick for a breaker limit: its default and each multiple of it up to the ceiling. */
export const safetyChoices = (defaultValue: number): number[] => Array.from({ length: SAFETY_CEILING }, (_, i) => defaultValue * (i + 1));

/**
 * The moderation rates an owner can pick for a bot: those its app allows, and `current` too when it is another allowed
 * value (a limit saved before this list).
 */
export function safetyRateChoices(ownApp: boolean, current: number = SAFETY_DEFAULTS.moderationPerMinute): number[] {
  const most = safetyRateCeiling(ownApp);
  const choices = [120, 300, 600, 1000].filter(choice => choice <= most);
  return choices.includes(current) || current > most ? choices : [...choices, current].sort((a, b) => a - b);
}

/**
 * What is wrong with limits asked for, or null: a breaker limit, a whole number from its default to SAFETY_CEILING times
 * it; the rate, from its default to its app's ceiling (lowering one isn't offered: the defaults are everyone's floor).
 */
export function safetyLimitsProblem(limits: SafetyLimits, ownApp: boolean): string | null {
  const check = (name: string, value: number, defaultValue: number) => {
    const most = defaultValue * SAFETY_CEILING;
    return Number.isInteger(value) && value >= defaultValue && value <= most ? null : `${name}: a whole number from ${defaultValue} to ${most}`;
  };
  const rate = limits.moderationPerMinute, lowest = SAFETY_DEFAULTS.moderationPerMinute, most = safetyRateCeiling(ownApp);
  const rateProblem = Number.isInteger(rate) && rate >= lowest && rate <= most ? null
    : `moderationPerMinute: a whole number from ${lowest} to ${most} ${ownApp ? "on its own Discord app" : `on the camel app (${SAFETY_RATE_CEILING.ownApp} on its own Discord app)`}`;
  return rateProblem
    ?? SAFETY_KINDS.map(kind => check(`breaker.${kind}`, limits.breaker[kind], SAFETY_DEFAULTS.breaker[kind])).find(Boolean)
    ?? null;
}

/**
 * Limits as stored (bot_safety_limits.limits) or sent: each missing or odd one is its default's, and a rate below the
 * default (saved when the default was lower) is the default: what an owner raised never lowers a bot. Its app's ceiling
 * is moderationRate's, when it is used: a limit set on its own app is kept while it is on the shared one.
 */
export function safetyLimitsFrom(value: unknown): SafetyLimits {
  const given = (value ?? {}) as { moderationPerMinute?: unknown; queue?: unknown; breaker?: Record<string, unknown> };
  const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : fallback);
  const breaker = {} as Record<SafetyKind, number>;
  for (const kind of SAFETY_KINDS) breaker[kind] = num(given.breaker?.[kind], SAFETY_DEFAULTS.breaker[kind]);
  return {
    moderationPerMinute: Math.max(SAFETY_DEFAULTS.moderationPerMinute, num(given.moderationPerMinute, SAFETY_DEFAULTS.moderationPerMinute)),
    queue: typeof given.queue === "boolean" ? given.queue : SAFETY_DEFAULTS.queue,
    breaker,
  };
}

/** Whether any limit is above its default. Turning "wait" off isn't a raise: it only makes a bot fail sooner. */
export const safetyLimitsRaised = (limits: SafetyLimits): boolean =>
  limits.moderationPerMinute > SAFETY_DEFAULTS.moderationPerMinute || SAFETY_KINDS.some(kind => limits.breaker[kind] > SAFETY_DEFAULTS.breaker[kind]);

/** Whether anything differs from the defaults: raised, or "wait" turned off. All at the defaults, a bot has no row. */
export const safetyLimitsChanged = (limits: SafetyLimits): boolean =>
  safetyLimitsRaised(limits) || limits.queue !== SAFETY_DEFAULTS.queue;

/** The limits that differ from the defaults, in a line: "300 moderation and role actions a minute (failing past it), 60 members banned…". */
export function raisedText(limits: SafetyLimits): string {
  const parts: string[] = [];
  if (limits.moderationPerMinute !== SAFETY_DEFAULTS.moderationPerMinute || limits.queue !== SAFETY_DEFAULTS.queue) {
    parts.push(`${limits.moderationPerMinute} ${SAFETY_LABELS.moderationPerMinute}${limits.queue ? "" : " (failing past it)"}`);
  }
  for (const kind of SAFETY_KINDS) if (limits.breaker[kind] !== SAFETY_DEFAULTS.breaker[kind]) parts.push(`${limits.breaker[kind]} ${SAFETY_LABELS[kind]}`);
  return parts.join(", ");
}
