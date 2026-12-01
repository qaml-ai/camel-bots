/**
 * Voice, boosts and audit log entries → the `VoiceEvent`s, `BoostEvent`s and `AuditEvent`s of the bots whose released
 * manifest asks (`voice`, `boosts`, `audit`), in the servers they are added to:
 * - VOICE_STATE_UPDATE (Discord's Voice States intent, not privileged) when someone's voice channel changes: a join, a
 *   leave or a move. `VoiceStates` keeps who is in which voice channel, per gateway, from GUILD_CREATE's voice states
 *   and each update; mute, deafen and streaming changes aren't changes. A gateway resumed by a new process gets no
 *   GUILD_CREATE: until someone's next change it doesn't know where they are, so that change is a join (or a leave
 *   without `from`).
 * - MESSAGE_CREATE of Discord's boost messages (type 8, and 9-11 when the boost took the server to level 1-3), which
 *   Discord posts in the server's system channel when its settings say so (on by default). Without the Message Content
 *   intent (an own app's, unless it has it) their text, the boosts' count, is empty: the count is 1 then.
 * - GUILD_AUDIT_LOG_ENTRY_CREATE (the Guild Moderation intent, not privileged), which Discord sends only where the app
 *   has View Audit Log. A camel bot's own actions are among them, by the camel app (their reason says which bot).
 * On a bring-your-own app's gateway they reach its one bot, the same way.
 */

import type { AuditEvent, BoostEvent, BotManifest, Snowflake, VoiceEvent } from "../types.ts";
import { person, snowflakeTime, type RawMember, type RawMessage, type RawUser } from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import { auditEntry, type RawAuditEntry } from "./manage.ts";

/** Discord's boost messages: a boost (8), and a boost that took the server to level 1, 2 or 3 (9-11). */
export const BOOST_TYPES: Readonly<Record<number, 0 | 1 | 2 | 3>> = Object.freeze({ 8: 0, 9: 1, 10: 2, 11: 3 });

/** VOICE_STATE_UPDATE's data, and a GUILD_CREATE's voice states, as far as this reads them. */
export interface RawVoiceState {
  guild_id?: Snowflake;
  channel_id: Snowflake | null;
  user_id: Snowflake;
  member?: RawMember & { user?: RawUser };
}

/** GUILD_AUDIT_LOG_ENTRY_CREATE's data. */
export interface RawAuditLogEntry extends RawAuditEntry { guild_id: Snowflake }

/** Someone's voice channel changed: where they were (undefined: unknown) and where they are (null: none). */
export interface VoiceChange { guild: Snowflake; user: Snowflake; from: Snowflake | null | undefined; to: Snowflake | null; raw: RawVoiceState }

/** A tracked voice channel occupant from gateway `GUILD_CREATE` / `VOICE_STATE_UPDATE`. */
export interface VoiceOccupant {
  userId: Snowflake;
  channelId?: Snowflake;
  bot?: boolean;
  name?: string;
}

interface TrackedVoiceMember {
  channelId: Snowflake;
  bot?: boolean;
  name?: string;
}

function voiceMemberName(member?: RawMember & { user?: RawUser }): string {
  if (!member || typeof member !== "object") return "";
  const raw =
    (typeof member.nick === "string" && member.nick) ||
    (typeof member.user?.global_name === "string" && member.user.global_name) ||
    (typeof member.user?.username === "string" && member.user.username) ||
    "";
  return raw.replace(/[\[\]\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
}

/** Serializable snapshot of `VoiceStates` so Workflow step rotations preserve seeded voice occupancy. */
export interface VoiceStatesSnapshot {
  seeded: Snowflake[];
  guilds: Record<Snowflake, VoiceOccupant[]>;
}

/** Who is in which voice channel, per server, as one gateway has seen it. */
export class VoiceStates {
  readonly #guilds = new Map<Snowflake, Map<Snowflake, TrackedVoiceMember>>();
  readonly #seeded = new Set<Snowflake>();

  /** Forget every guild's voice state (e.g. on a fresh READY after IDENTIFY). */
  clear(): void {
    this.#guilds.clear();
    this.#seeded.clear();
  }

  /** Serializes seeded guild IDs and current occupants for handoff across step rotations. */
  snapshot(): VoiceStatesSnapshot {
    const guilds: Record<Snowflake, VoiceOccupant[]> = {};
    for (const [guildId, users] of this.#guilds) {
      if (users.size === 0) continue;
      const list: VoiceOccupant[] = [];
      for (const [userId, entry] of users) {
        list.push({
          userId,
          channelId: entry.channelId,
          ...(entry.bot !== undefined ? { bot: entry.bot } : {}),
          ...(entry.name ? { name: entry.name } : {}),
        });
      }
      if (list.length > 0) guilds[guildId] = list;
    }
    return { seeded: [...this.#seeded], guilds };
  }

  /** Hydrates seeded guild IDs and current occupants from a prior step's snapshot. */
  restore(snap: VoiceStatesSnapshot | null | undefined): void {
    this.clear();
    if (!snap || typeof snap !== "object") return;
    if (Array.isArray(snap.seeded)) {
      for (const guildId of snap.seeded) {
        if (typeof guildId === "string" && guildId) this.#seeded.add(guildId);
      }
    }
    if (snap.guilds && typeof snap.guilds === "object") {
      for (const [guildId, occupants] of Object.entries(snap.guilds)) {
        if (!guildId || !Array.isArray(occupants)) continue;
        const users = new Map<Snowflake, TrackedVoiceMember>();
        for (const occ of occupants) {
          if (!occ || typeof occ.userId !== "string" || typeof occ.channelId !== "string") continue;
          users.set(occ.userId, {
            channelId: occ.channelId,
            ...(typeof occ.bot === "boolean" ? { bot: occ.bot } : {}),
            ...(typeof occ.name === "string" && occ.name ? { name: occ.name } : {}),
          });
        }
        if (users.size > 0) this.#guilds.set(guildId, users);
      }
    }
  }

  /**
   * Complete list of occupants currently in `(guild, channel)`, or `null` if `guild` has not been seeded by
   * `GUILD_CREATE` on this gateway instance (e.g. after a DO eviction + RESUME).
   */
  channelOccupants(guild: Snowflake, channel: Snowflake): VoiceOccupant[] | null {
    if (!this.#seeded.has(guild)) return null;
    const users = this.#guilds.get(guild);
    if (!users) return [];
    const out: VoiceOccupant[] = [];
    for (const [userId, entry] of users) {
      if (entry.channelId !== channel) continue;
      out.push({
        userId,
        channelId: channel,
        ...(entry.bot !== undefined ? { bot: entry.bot } : {}),
        ...(entry.name ? { name: entry.name } : {}),
      });
    }
    return out;
  }

  /** Take in a dispatch (in the order they come); a change of someone's channel, or null. */
  observe(type: string, data: unknown): VoiceChange | null {
    if (type === "READY") {
      for (const guild of (data as { guilds?: Array<{ id?: Snowflake }> })?.guilds ?? []) {
        if (guild?.id) {
          this.#guilds.delete(guild.id);
          this.#seeded.delete(guild.id);
        }
      }
      return null;
    }
    if (type === "GUILD_CREATE") {
      const guild = data as {
        id?: Snowflake;
        unavailable?: boolean;
        voice_states?: RawVoiceState[];
        members?: Array<RawMember & { user?: RawUser }>;
      };
      if (!guild?.id || guild.unavailable) return null;
      const members = new Map<Snowflake, RawMember & { user?: RawUser }>();
      for (const m of guild.members ?? []) {
        if (m?.user?.id) members.set(m.user.id, m);
      }
      const occupants = new Map<Snowflake, TrackedVoiceMember>();
      for (const v of guild.voice_states ?? []) {
        if (!v?.channel_id || !v.user_id) continue;
        const member = v.member ?? members.get(v.user_id);
        const bot = typeof member?.user?.bot === "boolean" ? member.user.bot : undefined;
        const name = voiceMemberName(member);
        occupants.set(v.user_id, {
          channelId: v.channel_id,
          ...(bot !== undefined ? { bot } : {}),
          ...(name ? { name } : {}),
        });
      }
      this.#seeded.add(guild.id);
      if (occupants.size) this.#guilds.set(guild.id, occupants);
      else this.#guilds.delete(guild.id);
      return null;
    }
    if (type === "GUILD_DELETE") {
      const guild = data as { id?: Snowflake; unavailable?: boolean };
      if (guild?.id) {
        this.#seeded.delete(guild.id);
        if (!guild.unavailable) this.#guilds.delete(guild.id);
      }
      return null;
    }
    if (type !== "VOICE_STATE_UPDATE") return null;
    const state = data as RawVoiceState;
    if (!state?.guild_id || !state.user_id) return null;
    let users = this.#guilds.get(state.guild_id);
    const before = users?.get(state.user_id);
    const known = before !== undefined;
    const from = before?.channelId;
    const to = state.channel_id ?? null;
    if (to) {
      if (!users) this.#guilds.set(state.guild_id, (users = new Map()));
      const bot = typeof state.member?.user?.bot === "boolean" ? state.member.user.bot : before?.bot;
      const name = voiceMemberName(state.member) || before?.name || "";
      users.set(state.user_id, {
        channelId: to,
        ...(bot !== undefined ? { bot } : {}),
        ...(name ? { name } : {}),
      });
    } else if (users) {
      users.delete(state.user_id);
      if (users.size === 0) this.#guilds.delete(state.guild_id);
    }
    if (known && from === to) return null;
    return { guild: state.guild_id, user: state.user_id, from: known ? from! : undefined, to, raw: state };
  }
}

function voiceEvent(bot: string, change: VoiceChange): VoiceEvent | null {
  const { from, to } = change;
  // Unknown before and gone now with nothing known: a leave from where camel didn't see them.
  const action = to === null ? "leave" : from ? "move" : "join";
  const user = change.raw.member?.user;
  return {
    kind: "voice", bot, action, guild: change.guild, channel: to, ...(from ? { from } : {}),
    user: user ? person(user, change.raw.member, change.guild) : { id: change.user, name: "" }, at: Date.now(), member: { bot: user?.bot === true },
  };
}

function boostEvent(bot: string, message: RawMessage): BoostEvent | null {
  const level = BOOST_TYPES[message.type ?? -1];
  if (level === undefined || !message.guild_id) return null;
  const count = /^\d{1,3}$/.test(message.content ?? "") ? Number(message.content) : 1;
  return {
    kind: "boost", bot, guild: message.guild_id, channel: message.channel_id, user: person(message.author, message.member, message.guild_id), at: snowflakeTime(message.id),
    boost: { count: Math.max(1, count), ...(level ? { level } : {}) }, message: { id: message.id },
  };
}

function auditEvent(bot: string, raw: RawAuditLogEntry): AuditEvent {
  const entry = auditEntry(raw);
  return { kind: "audit", bot, guild: raw.guild_id, channel: null, user: entry.user ? { id: entry.user, name: "" } : null, at: entry.at, entry };
}

/** The bots added to `guild` whose manifest asks for `flag`. */
async function asking(directory: BotDirectory, guild: Snowflake, flag: "voice" | "boosts" | "audit"): Promise<string[]> {
  return (await directory.guildBots(guild)).filter((b) => b.manifest?.[flag] === true).map((b) => b.bot.id);
}

export async function routeVoice(directory: BotDirectory, appUserId: Snowflake, change: VoiceChange | null): Promise<VoiceEvent[]> {
  if (!change || change.user === appUserId) return [];
  return (await asking(directory, change.guild, "voice")).flatMap((bot) => voiceEvent(bot, change) ?? []);
}

/** A message's boost events: none unless it is one of Discord's boost messages. */
export async function routeBoost(directory: BotDirectory, message: RawMessage): Promise<BoostEvent[]> {
  if (!message.guild_id || BOOST_TYPES[message.type ?? -1] === undefined) return [];
  return (await asking(directory, message.guild_id, "boosts")).flatMap((bot) => boostEvent(bot, message) ?? []);
}

export async function routeAudit(directory: BotDirectory, raw: RawAuditLogEntry): Promise<AuditEvent[]> {
  if (!raw?.guild_id || !raw.id) return [];
  return (await asking(directory, raw.guild_id, "audit")).map((bot) => auditEvent(bot, raw));
}

/** A bring-your-own app's bot's manifest, when it is added to `guild`. */
async function appBotIn(directory: BotDirectory, bot: BotProfile, guild: Snowflake): Promise<BotManifest | null> {
  const binding = await directory.binding(bot.id, guild);
  if (!binding || (!binding.all && !binding.channels.length)) return null;
  return directory.manifest(bot.id);
}

export async function routeAppVoice(directory: BotDirectory, bot: BotProfile, appUserId: Snowflake, change: VoiceChange | null): Promise<VoiceEvent[]> {
  if (!change || change.user === appUserId || (await appBotIn(directory, bot, change.guild))?.voice !== true) return [];
  const event = voiceEvent(bot.id, change);
  return event ? [event] : [];
}

export async function routeAppBoost(directory: BotDirectory, bot: BotProfile, message: RawMessage): Promise<BoostEvent[]> {
  if (!message.guild_id || BOOST_TYPES[message.type ?? -1] === undefined || (await appBotIn(directory, bot, message.guild_id))?.boosts !== true) return [];
  const event = boostEvent(bot.id, message);
  return event ? [event] : [];
}

export async function routeAppAudit(directory: BotDirectory, bot: BotProfile, raw: RawAuditLogEntry): Promise<AuditEvent[]> {
  if (!raw?.guild_id || !raw.id || (await appBotIn(directory, bot, raw.guild_id))?.audit !== true) return [];
  return [auditEvent(bot.id, raw)];
}
