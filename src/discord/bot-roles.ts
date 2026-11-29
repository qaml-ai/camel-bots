/**
 * Which bot a role belongs to. Discord's suggestions offer two things named after a bot, its user and the role made for
 * it when it joined (`tags.bot_id`), so a person may mention either; a message's `mention_roles` says which roles it
 * mentions, not whose they are. Only a message with role mentions asks, and an unknown role is looked up once over REST
 * with the server's whole list, however many it mentions. A role keeps its bot, so entries only leave when the map is
 * full (oldest first).
 */

import type { Snowflake } from "../types.ts";
import { isSnowflake, type RawMessage } from "./api.ts";
import type { DiscordRest } from "./rest.ts";

interface RawTaggedRole {
  id: Snowflake;
  tags?: { bot_id?: Snowflake };
}

export class BotRoles {
  readonly #rest: DiscordRest | null;
  readonly #max: number;
  /** role → the bot user it belongs to, or null when it is no bot's. */
  readonly #owners: Map<Snowflake, Snowflake | null>;
  readonly #lookups = new Map<string, Promise<void>>();

  /** `owners`: what is known, when it outlives this instance (a Cloudflare Worker's isolate, as ThreadMap's `parents`). */
  constructor(options: { rest?: DiscordRest; max?: number; owners?: Map<Snowflake, Snowflake | null> } = {}) {
    this.#rest = options.rest ?? null;
    this.#max = options.max ?? 100_000;
    this.#owners = options.owners ?? new Map();
  }

  /**
   * Whether a message mentions the role of the bot user `self`. `rest` looks unknown roles up with another app's token
   * (a bring-your-own app sees servers the shared app may not be in). A lookup that fails counts as no: never throws.
   */
  async mentioned(message: Pick<RawMessage, "guild_id" | "mention_roles">, self: Snowflake, rest: DiscordRest | null = this.#rest): Promise<boolean> {
    const roles = message.mention_roles ?? [];
    if (!roles.length || !message.guild_id) return false;
    if (rest && !roles.every(role => this.#owners.has(role))) await this.#lookup(message.guild_id, self, rest);
    return roles.some(role => this.#owners.get(role) === self);
  }

  #lookup(guild: Snowflake, self: Snowflake, rest: DiscordRest): Promise<void> {
    const key = `${self}:${guild}`;
    const pending = this.#lookups.get(key);
    if (pending) return pending;
    const lookup = rest
      .get<RawTaggedRole[]>(`/guilds/${guild}/roles`)
      .then(roles => { for (const role of roles) this.#set(role); })
      // Not remembered: access can change, and the message is treated as if it didn't mention the bot.
      .catch(error => console.error(JSON.stringify({ type: "bot_roles_lookup_failed", guild, error: (error as Error).message })))
      .finally(() => this.#lookups.delete(key));
    this.#lookups.set(key, lookup);
    return lookup;
  }

  #set(role: RawTaggedRole): void {
    if (!isSnowflake(role.id)) return;
    this.#owners.delete(role.id);
    this.#owners.set(role.id, role.tags?.bot_id ?? null);
    if (this.#owners.size > this.#max) this.#owners.delete(this.#owners.keys().next().value!);
  }
}
