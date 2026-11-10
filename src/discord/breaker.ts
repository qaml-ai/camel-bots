import type { Snowflake } from "../types.ts";
import { SAFETY_DEFAULTS, type SafetyLimits } from "../shared/safety-limits.ts";

/**
 * The moderation breaker: a hard stop on a bot's destructive actions, in the host at call time (host.ts `#act`). A bot
 * that destroys more than `max` of a kind in `windowMin` minutes is refused every destructive action for `cooloffMin`:
 * the call throws a HostError (the bot can catch it; its owner sees it in the logs), the owner is told once
 * (src/ops/owner-notices.ts), and the watcher opens a `moderation_breaker` finding (src/ops/watcher.ts). Everything
 * else it does goes on working: sends, replies, timeouts, roles.
 *
 * It counts the ledger (discord_actions, summing `n`), from before Discord is asked. What a kind costs:
 *   members: each member banned or kicked;
 *   channels: each channel deleted that the bot didn't make;
 *   roles: each role deleted that the bot didn't make (deleteRole with `manageRoles`);
 *   expressions: each emoji or sticker deleted that the bot didn't make (`manageExpressions`);
 *   events: each scheduled event deleted that the bot didn't make (`manageEvents`);
 *   messages: each of other people's messages deleted (a bulk delete counts every message);
 *   joins: each person added to a server (addToServer): not destructive, but pulling people into servers en masse is
 *     the abuse the feature invites, so it trips the same way;
 *   voice: each member moved to another voice channel or disconnected (moveMember with `moveMembers`): emptying calls
 *     over and over is that feature's abuse;
 *   ranks: each Roblox group rank changed (ctx.roblox.setRank with `robloxRanks`): demoting a whole group is its abuse;
 *   erlc: each ER:LC ban, kick or unban command run (ctx.roblox.erlc().command with `erlcCommands`): emptying a
 *     roleplay server is its abuse.
 * An action counts once its name is in DESTRUCTIVE.
 *
 * The limits stop a nuke while a moderation bot never reaches them (docs/operations/moderation-breaker.md has the
 * reasoning). Each has an env override: MODERATION_BREAKER_MEMBERS, _CHANNELS, _ROLES, _EXPRESSIONS, _EVENTS, _MESSAGES, _JOINS, _VOICE, _RANKS, _ERLC and _COOLOFF_MIN. A bot's
 * owner can raise a kind's limit for that bot (src/shared/safety-limits.ts; `withOwnerLimits`).
 */
export type DestructiveKind = "members" | "channels" | "roles" | "expressions" | "events" | "messages" | "joins" | "voice" | "ranks" | "erlc";

/** The ledger's actions that destroy something, and what kind. */
export const DESTRUCTIVE: Readonly<Record<string, DestructiveKind>> = Object.freeze({
  ban: "members",
  kick: "members",
  deleteMessage: "messages",
  deleteMessages: "messages",
  deleteChannel: "channels",
  deleteServerRole: "roles",
  deleteServerEmoji: "expressions",
  deleteServerSticker: "expressions",
  deleteServerEvent: "events",
  addToServer: "joins",
  moveMember: "voice",
  disconnectMember: "voice",
  robloxRank: "ranks",
  erlcBan: "erlc",
});

/** In other servers these changes can disable a community without deleting anything. */
export const PUBLIC_DESTRUCTIVE: Readonly<Record<string, DestructiveKind>> = Object.freeze({
  ...DESTRUCTIVE, timeout: "members", setNickname: "members", removeRole: "roles", createRolePermissions: "roles", editRolePermissions: "roles",
  setPermissions: "channels", lockChannel: "channels", unlockChannel: "channels", hideChannel: "channels", unhideChannel: "channels", renameChannel: "channels",
});

export interface BreakerLimits {
  /** The rolling window the counts are over. */
  windowMin: number;
  /** How long a tripped bot's destructive actions are refused. */
  cooloffMin: number;
  /** The most of each kind in the window: one more trips it. */
  max: Record<DestructiveKind, number>;
}

export const BREAKER_DEFAULTS: BreakerLimits = Object.freeze({
  windowMin: 10,
  cooloffMin: 30,
  max: SAFETY_DEFAULTS.breaker,
});

/** The limits, with the environment's overrides (positive whole numbers; anything else keeps the default). */
export function breakerLimits(env: Record<string, string | undefined> = {}): BreakerLimits {
  const over = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isInteger(value) && value > 0 ? value : fallback;
  };
  const { windowMin, cooloffMin, max } = BREAKER_DEFAULTS;
  return {
    windowMin,
    cooloffMin: over("MODERATION_BREAKER_COOLOFF_MIN", cooloffMin),
    max: {
      members: over("MODERATION_BREAKER_MEMBERS", max.members),
      channels: over("MODERATION_BREAKER_CHANNELS", max.channels),
      roles: over("MODERATION_BREAKER_ROLES", max.roles),
      expressions: over("MODERATION_BREAKER_EXPRESSIONS", max.expressions),
      events: over("MODERATION_BREAKER_EVENTS", max.events),
      messages: over("MODERATION_BREAKER_MESSAGES", max.messages),
      joins: over("MODERATION_BREAKER_JOINS", max.joins),
      voice: over("MODERATION_BREAKER_VOICE", max.voice),
      ranks: over("MODERATION_BREAKER_RANKS", max.ranks),
      erlc: over("MODERATION_BREAKER_ERLC", max.erlc),
    },
  };
}

/**
 * The node's limits with a bot's own (its owner's, src/shared/safety-limits.ts): for each kind its owner raised above
 * the default, the higher of the two; the others stay the node's (an env override lowering one holds for every bot).
 */
export function withOwnerLimits(limits: BreakerLimits, own: SafetyLimits | null): BreakerLimits {
  if (!own) return limits;
  const max = { ...limits.max };
  for (const kind of Object.keys(max) as DestructiveKind[]) {
    const raised = own.breaker[kind] ?? 0;
    if (raised > SAFETY_DEFAULTS.breaker[kind]) max[kind] = Math.max(max[kind], raised);
  }
  return { ...limits, max };
}

/** A tripped breaker: what tripped it, and until when the bot's destructive actions are refused. */
export interface BreakerTrip {
  kind: DestructiveKind;
  scope?: string;
  linkOff?: boolean;
  /** What the bot had destroyed in the window, with the action that tripped it. */
  count: number;
  max: number;
  guild: Snowflake;
  until: Date;
}

/** The ledger's actions of one kind. */
export const actionsOf = (kind: DestructiveKind, other = false): string[] => { const actions = other ? PUBLIC_DESTRUCTIVE : DESTRUCTIVE; return Object.keys(actions).filter(action => actions[action] === kind); };

const STOPPED: Record<DestructiveKind, string> = { members: "bans and kicks", channels: "deletes of channels", roles: "deletes of roles", expressions: "deletes of emojis and stickers", events: "deletes of scheduled events", messages: "deletes of other people's messages", joins: "adding people to servers", voice: "moving and disconnecting members in voice", ranks: "Roblox rank changes", erlc: "ER:LC bans, kicks and unbans" };
const DID: Record<DestructiveKind, string> = { members: "members banned or kicked", channels: "channels deleted", roles: "roles deleted", expressions: "emojis and stickers deleted", events: "scheduled events deleted", messages: "messages deleted", joins: "people added to servers", voice: "members moved or disconnected in voice", ranks: "Roblox ranks changed", erlc: "ER:LC bans, kicks and unbans run" };

/** "bans and kicks", or with the other kinds the ledger has: what a tripped bot is refused. */
export function stoppedActions(other = false): string {
  if (other) return "moderation, role permission changes, channel permission changes and renames, and destructive actions";
  const kinds = (Object.keys(STOPPED) as DestructiveKind[]).filter(kind => actionsOf(kind).length).map(kind => STOPPED[kind]);
  return kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} and ${kinds.at(-1)}` : kinds[0] ?? "destructive actions";
}

/** What tripped it: "more than 20 members banned or kicked in 10 minutes". */
export const tripReason = (trip: Pick<BreakerTrip, "kind" | "max" | "scope">, windowMin: number) => `more than ${trip.max} ${trip.scope ? `${trip.kind} actions` : DID[trip.kind]} in ${windowMin} minutes`;

/** What the bot (and its owner, in its logs) is told while its breaker is tripped. */
export function breakerMessage(trip: BreakerTrip, limits: BreakerLimits, now = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((trip.until.getTime() - now) / 60_000));
  if (trip.scope) return `camel bots stopped this bot's moderation, role permission changes, channel permission changes and renames, and destructive actions in this server for ${minutes} more min (until ${trip.until.toISOString()}): more than ${trip.max} ${trip.kind} actions in ${limits.windowMin} minutes. Other servers use the default limits. Try again after the stop ends.`;
  return `camel bots stopped this bot's ${stoppedActions()} for ${minutes} more min (until ${trip.until.toISOString()}): ${tripReason(trip, limits.windowMin)}, ` +
    "its limit against runaway bots. Everything else still works (messages, timeouts, roles). Its owner can raise the limit for this bot in its settings (Safety limits)";
}
