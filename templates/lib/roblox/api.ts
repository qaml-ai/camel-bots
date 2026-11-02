// What roblox lets other modules read (`core.module("roblox")`) and hear (its bus events), and the two helpers that
// reach core's registry for it. core/events.ts has no roblox entry on this main yet: verification's pull request adds
// `Apis.roblox` with these methods, and the module's own events belong beside it. Until then these types are the seam,
// and the two casts below are the only places that know the registry is behind.
import type { Ctx } from "camel-bots";
import type { Core } from "../core/index.ts";
import type { RobloxSettings } from "./settings.ts";

/** A member's Roblox account as this module knows it (roblox.md 8.5). `rank` null: never read, or the group isn't known. */
export interface RobloxAccount {
  id: number; name: string; displayName: string; via: string; inGroup: boolean; rank: number | null; rankName: string | null; checkedAt: number;
}

/** What `check` came to: `text` is for the member, `staffText` for staff (verification's review card). */
export type RobloxCheck =
  | { ok: true; account: RobloxAccount }
  | { ok: false; why: "unlinked" | "young" | "group" | "banned" | "shared" | "busy"; text: string; staffText: string };

/** What other modules read: reads only, never a write (writes are the bus's). */
export interface RobloxApi {
  /** Their linked account as this server knows it, or null (not linked). `live`: read camel's link and their groups now. */
  account(guild: string, user: string, options?: { live?: boolean }): Promise<RobloxAccount | null>;
  /** Roblox usernames of those of `users` linked here (one query): `{ [user]: name }`. */
  namesOf(guild: string, users: readonly string[]): Promise<Record<string, string>>;
  /** Whether their account passes this server's requirements. It reads only: nothing is kept, nothing changes in Discord. */
  check(guild: string, user: string): Promise<RobloxCheck>;
  /** The member linked to that Roblox account here, or null. */
  discordOf(guild: string, robloxId: number): Promise<string | null>;
  /** Every role it keeps in sync (binds and the Role for linked members), so others don't hand them out. */
  boundRoles(guild: string): Promise<string[]>;
  group(guild: string): Promise<{ id: number; name: string; url: string } | null>;
  /** True when Rank from accepted applications is on and a ranking key is saved. */
  ranksFromDiscord(guild: string): Promise<boolean>;
}

/** The roster reads roblox uses (rp-community.md's roster, parked): its department rank roles, and a member's callsign. */
export interface RosterApi {
  rankRoles(guild: string): Promise<Array<{ role: string; dept: string }>>;
  callsignOf(guild: string, user: string): Promise<string | null>;
}

/** roblox's events on the bus (roblox.md 8.5, seams.md 3.1). */
export interface RobloxEvents {
  /** A member's link is new here or changed. `first`: never linked here before. */
  "roblox:linked": { guild: string; user: { id: string; name: string; avatar?: string }; account: { id: number; name: string; displayName: string }; first: boolean };
  /** After every group rank the module set or saw. `by`: a staff id, `applications:<n>`, a module's id, or "" (seen on Roblox). */
  "roblox:rank-changed": {
    guild: string; user: string | null; account: { id: number; name: string }; group: { id: number; name: string };
    from: { rank: number; name: string }; to: { rank: number; name: string }; by: string; reason: string;
  };
  /** Set someone's group rank (the bot's `custom`): `rank` a number or a rank's name; `from` the asking module's id. */
  "roblox:set-rank": { guild: string; user: string; rank: number | string; by: string; reason: string; from: string };
  /** Check someone's Roblox roles now. */
  "roblox:sync": { guild: string; user: string };
}

/** What roblox answers for the events that ask. */
export interface RobloxAnswers {
  "roblox:set-rank": { ok: true; from: { rank: number; name: string }; to: { rank: number; name: string } } | { ok: false; text: string };
  /** What the check changed, in words. */
  "roblox:sync": { text: string };
}

/** What a listener of `K` answers: nothing, for the two events that only say what happened. */
export type RobloxAnswerOf<K extends keyof RobloxEvents> = K extends keyof RobloxAnswers ? RobloxAnswers[K] : never;

/** A roblox bus listener, typed from RobloxEvents until core's own Events has them. */
export type RobloxListener<K extends keyof RobloxEvents> =
  (data: RobloxEvents[K], ctx: Ctx, core: Core<RobloxSettings>) => Promise<RobloxAnswerOf<K> | void> | RobloxAnswerOf<K> | void;
/** The roblox events a module may listen to. */
export type RobloxOn = { [K in keyof RobloxEvents]?: RobloxListener<K> };

type Emit = <K extends keyof RobloxEvents>(name: K, data: RobloxEvents[K]) => Promise<Array<RobloxAnswerOf<K>>>;

/** core.emit for roblox's own events, which core's Events map doesn't have yet. */
export function emitRoblox<K extends keyof RobloxEvents>(core: Core<RobloxSettings>, name: K, data: RobloxEvents[K]): Promise<Array<RobloxAnswerOf<K>>> {
  return (core.emit as unknown as Emit)(name, data);
}

/** roster's api through core's registry, when rp-community's roster is in the bot (core has no `roster` entry yet). */
export function rosterApi(core: Core<RobloxSettings>): RosterApi | null {
  if (!core.has("roster")) return null;
  return (core as unknown as { module(id: string): RosterApi | null }).module("roster");
}
