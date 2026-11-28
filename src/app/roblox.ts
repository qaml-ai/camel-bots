import { HostError } from "../discord/index.ts";

/**
 * Roblox's web APIs for bots (ctx.roblox; docs/guides.md "Roblox"): public reads with a cache, and group rank changes
 * through Open Cloud with the group owner's API key. One per node, shared by every bot on it.
 *
 * Why here and not each bot's ctx.fetch: Roblox limits its public APIs per IP address per minute (users.roblox.com's
 * /v1/users/:id 30, groups' /v2/groups 60 a minute), and every bot on a node calls from the same few addresses. So reads
 * are cached (a user 10 minutes, their groups 1 minute, a game's player count 1 minute), the same read made twice at
 * once goes out once, and the limit each answer reports (x-ratelimit-remaining and -reset) is kept per endpoint: a call
 * waits for the window to turn when that is soon (MAX_WAIT_MS), and otherwise fails saying when to try again, instead
 * of piling more requests onto a limit that is already spent. A 429 is the same; a 5xx is asked once more.
 */

/** A Roblox account. `description`, `created` and `banned` come only from `user` (not `users`'s batch). */
export interface RobloxUser {
  id: number;
  name: string;
  displayName: string;
  verified: boolean;
  description?: string;
  created?: string;
  banned?: boolean;
}
export interface RobloxRole { id: number; name: string; rank: number; memberCount?: number }
export interface RobloxMembership { group: { id: number; name: string; memberCount: number; verified: boolean }; role: { id: number; name: string; rank: number } }
export interface RobloxGroup {
  id: number;
  name: string;
  description: string;
  owner: { id: number; type: string } | null;
  created: string;
  verified: boolean;
  /** Lowest rank first, as Roblox lists them; the guest role (rank 0) included. */
  roles: RobloxRole[];
}
export interface RobloxGame {
  /** The universe (experience) id. */
  id: number;
  rootPlaceId: number;
  name: string;
  description: string;
  creator: { id: number; name: string; type: string };
  playing: number;
  visits: number;
  maxPlayers: number;
  favorites: number;
  created: string;
  updated: string;
}
export type AvatarType = "headshot" | "bust" | "full";
export interface RankChange { group: number; user: number; from: RobloxRole; to: RobloxRole; changed: boolean }

/** The sizes every one of Roblox's avatar pictures has (square, px). */
export const AVATAR_SIZES = [48, 60, 75, 100, 150, 180, 352, 420] as const;
const AVATAR_PATHS: Record<AvatarType, string> = { headshot: "avatar-headshot", bust: "avatar-bust", full: "avatar" };

/** How long each read is kept (ms). */
export const ROBLOX_CACHE_MS = {
  user: 10 * 60_000,
  name: 10 * 60_000,
  avatar: 10 * 60_000,
  groups: 60_000,
  group: 10 * 60_000,
  game: 60_000,
  universe: 24 * 3600_000,
  /** A read that found nothing (no such user, group or game). */
  missing: 60_000,
} as const;
/** The longest a call waits for Roblox's window to turn before it fails instead. */
export const MAX_WAIT_MS = 3_000;
const MAX_ENTRIES = 20_000;
const TIMEOUT_MS = 10_000;

export interface RobloxOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** One origin standing in for every Roblox host (tests): `https://users.roblox.com/v1/x` is asked as `<base>/users/v1/x`. */
  base?: string;
}

type Sub = "users" | "thumbnails" | "groups" | "games" | "apis";
type Answer = { status: number; body: unknown };

const id = (value: unknown, what: string): number => {
  const number = typeof value === "string" && /^\d{1,19}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) throw new HostError(`${what} must be a Roblox id (a whole number above 0)`);
  return number;
};

/** A Roblox username: 3 to 20 letters, digits and one underscore at most, not at either end. */
export const USERNAME = /^(?=.{3,20}$)[A-Za-z0-9]+(?:_[A-Za-z0-9]+)?$/;

export class Roblox {
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #base: string | undefined;
  /** Reads by key, newest last (a Map's order): each a promise, so the same read at once goes out once. */
  readonly #cache = new Map<string, { expires: number; value: Promise<unknown> }>();
  /** Each endpoint's window as Roblox last reported it. */
  readonly #limits = new Map<string, { remaining: number; resetAt: number }>();

  constructor(options: RobloxOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.#base = options.base?.replace(/\/$/, "");
  }

  #url(sub: Sub, path: string): string {
    return this.#base ? `${this.#base}/${sub}${path}` : `https://${sub}.roblox.com${path}`;
  }

  /** A read kept for `ms` (`missing` when it found nothing), made once however many ask at once. */
  #cached<T>(key: string, ms: number, read: () => Promise<T>): Promise<T> {
    const now = this.#now();
    const hit = this.#cache.get(key);
    if (hit && hit.expires > now) return hit.value as Promise<T>;
    const value = read();
    const entry = { expires: Infinity, value };
    this.#cache.delete(key);
    this.#cache.set(key, entry);
    if (this.#cache.size > MAX_ENTRIES) this.#cache.delete(this.#cache.keys().next().value!);
    value.then(
      found => { entry.expires = this.#now() + (found === null ? ROBLOX_CACHE_MS.missing : ms); },
      () => { if (this.#cache.get(key) === entry) this.#cache.delete(key); },
    );
    return value;
  }

  /** Forget what is kept about a user's groups (after their rank changed). */
  forgetGroups(user: number): void {
    this.#cache.delete(`groups:${user}`);
  }

  /**
   * One request to Roblox, within the endpoint's window (`bucket`): waits for it to turn when that is within
   * MAX_WAIT_MS, else fails saying when to try again. A 429 counts as a spent window; a 5xx or no answer is asked once
   * more. `what` names it in errors.
   */
  async #request(sub: Sub, path: string, bucket: string, what: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}, again = true): Promise<Answer> {
    const limit = this.#limits.get(bucket);
    if (limit && limit.remaining <= 0) {
      const wait = limit.resetAt - this.#now();
      if (wait > MAX_WAIT_MS) throw new HostError(`Roblox's rate limit for ${what} is used up: try again in ${Math.ceil(wait / 1000)} s`);
      if (wait > 0) await this.#sleep(wait);
      this.#limits.delete(bucket);
    }
    let response: Response;
    try {
      response = await this.#fetch(this.#url(sub, path), {
        method: init.method ?? "GET",
        headers: { accept: "application/json", ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      if (again) return this.#request(sub, path, bucket, what, init, false);
      throw new HostError(`Roblox didn't answer for ${what}: try again in a minute`);
    }
    this.#note(bucket, response);
    if (response.status === 429) {
      if (again) {
        const wait = (this.#limits.get(bucket)?.resetAt ?? 0) - this.#now();
        if (wait <= MAX_WAIT_MS) {
          if (wait > 0) await this.#sleep(wait);
          this.#limits.delete(bucket);
          return this.#request(sub, path, bucket, what, init, false);
        }
      }
      const wait = Math.max(1, Math.ceil(((this.#limits.get(bucket)?.resetAt ?? this.#now()) - this.#now()) / 1000));
      throw new HostError(`Roblox's rate limit for ${what} is used up: try again in ${wait} s`);
    }
    if (response.status >= 500) {
      if (again) return this.#request(sub, path, bucket, what, init, false);
      throw new HostError(`Roblox answered ${response.status} for ${what}: try again in a minute`);
    }
    const text = await response.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    return { status: response.status, body };
  }

  /** The window an answer reports (`x-ratelimit-remaining`, `x-ratelimit-reset` in seconds), or a 429's. */
  #note(bucket: string, response: Response): void {
    const first = (name: string) => {
      const value = Number.parseFloat((response.headers.get(name) ?? "").split(",")[0]!);
      return Number.isFinite(value) ? value : null;
    };
    const remaining = first("x-ratelimit-remaining");
    const reset = first("x-ratelimit-reset") ?? first("retry-after");
    if (response.status === 429) this.#limits.set(bucket, { remaining: 0, resetAt: this.#now() + (reset ?? 5) * 1000 });
    else if (remaining !== null && reset !== null) this.#limits.set(bucket, { remaining, resetAt: this.#now() + reset * 1000 });
  }

  /** Roblox's own words for a refusal, when it gave some. */
  static #said(body: unknown): string {
    const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const errors = Array.isArray(record.errors) ? record.errors as Array<Record<string, unknown>> : [];
    const message = typeof record.message === "string" ? record.message : typeof errors[0]?.message === "string" ? errors[0].message as string : "";
    return message.slice(0, 200);
  }

  #failed(what: string, answer: Answer): HostError {
    const said = Roblox.#said(answer.body);
    return new HostError(`Roblox refused ${what} (${answer.status}${said ? `: ${said}` : ""})`);
  }

  /** A user by id or username (`@` before it allowed); null when there is none. */
  async user(idOrName: number | string): Promise<RobloxUser | null> {
    const asked = typeof idOrName === "string" ? idOrName.trim().replace(/^@/, "") : idOrName;
    const user = typeof asked === "string" && !/^\d+$/.test(asked) ? await this.idOf(asked) : id(asked, "the user");
    return user === null ? null : this.#cached(`user:${user}`, ROBLOX_CACHE_MS.user, () => this.#userNow(user));
  }

  async #userNow(user: number): Promise<RobloxUser | null> {
    const answer = await this.#request("users", `/v1/users/${user}`, "users:user", "a user");
    if (answer.status === 404 || answer.status === 400) return null;
    if (answer.status !== 200) throw this.#failed("a user", answer);
    if (!answer.body || typeof answer.body !== "object" || typeof (answer.body as { id?: unknown }).id !== "number") {
      throw new HostError("Roblox returned an unexpected response for a user: try again in a minute");
    }
    const raw = answer.body as { id: number; name: string; displayName: string; description?: string; created?: string; isBanned?: boolean; hasVerifiedBadge?: boolean };
    return { id: raw.id, name: raw.name, displayName: raw.displayName, verified: raw.hasVerifiedBadge === true, description: raw.description ?? "", created: raw.created ?? "", banned: raw.isBanned === true };
  }

  /** A user's profile description now, not kept (a profile-code check reads it once). */
  async descriptionNow(user: number): Promise<string | null> {
    const found = await this.#userNow(id(user, "the user"));
    return found ? found.description ?? "" : null;
  }

  /** The id of the account named `name` (a username, not a display name), or null. */
  async idOf(name: string): Promise<number | null> {
    if (!USERNAME.test(name)) return null;
    return this.#cached(`name:${name.toLowerCase()}`, ROBLOX_CACHE_MS.name, async () => {
      const answer = await this.#request("users", "/v1/usernames/users", "users:names", "a username", { method: "POST", body: { usernames: [name], excludeBannedUsers: false } });
      if (answer.status !== 200) throw this.#failed("a username", answer);
      const found = (answer.body as { data?: Array<{ id: number }> }).data?.[0];
      return found ? found.id : null;
    });
  }

  /** Up to 100 users by id at once (no description, created or banned): the ones that exist, in the order asked. */
  async users(ids: ReadonlyArray<number | string>): Promise<RobloxUser[]> {
    if (!Array.isArray(ids) || ids.length > 100) throw new HostError("ctx.roblox.users takes an array of at most 100 ids");
    const wanted = [...new Set(ids.map(value => id(value, "each user")))];
    if (!wanted.length) return [];
    const answer = await this.#request("users", "/v1/users", "users:batch", "users", { method: "POST", body: { userIds: wanted, excludeBannedUsers: false } });
    if (answer.status !== 200) throw this.#failed("users", answer);
    const found = new Map(((answer.body as { data?: Array<{ id: number; name: string; displayName: string; hasVerifiedBadge?: boolean }> }).data ?? [])
      .map(raw => [raw.id, { id: raw.id, name: raw.name, displayName: raw.displayName, verified: raw.hasVerifiedBadge === true }]));
    return wanted.flatMap(user => found.get(user) ?? []);
  }

  /** The URL of a user's avatar picture (PNG), or null (none yet, or a banned account's). */
  async avatar(user: number | string, options: { type?: AvatarType; size?: number } = {}): Promise<string | null> {
    const who = id(user, "the user");
    const type = options.type ?? "headshot";
    if (!Object.hasOwn(AVATAR_PATHS, type)) throw new HostError("type is headshot, bust or full");
    const size = options.size ?? (type === "full" ? 420 : 150);
    if (!(AVATAR_SIZES as readonly number[]).includes(size)) throw new HostError(`size is one of ${AVATAR_SIZES.join(", ")}`);
    return this.#cached(`avatar:${type}:${size}:${who}`, ROBLOX_CACHE_MS.avatar, async () => {
      for (let attempt = 0; ; attempt++) {
        const answer = await this.#request("thumbnails", `/v1/users/${AVATAR_PATHS[type]}?userIds=${who}&size=${size}x${size}&format=Png&isCircular=false`, `thumbnails:${type}`, "an avatar");
        if (answer.status === 400) return null;
        if (answer.status !== 200) throw this.#failed("an avatar", answer);
        const found = (answer.body as { data?: Array<{ state?: string; imageUrl?: string | null }> }).data?.[0];
        // Roblox renders a picture on first ask: once more after a moment.
        if (found?.state === "Pending" && attempt === 0) { await this.#sleep(1_000); continue; }
        return found?.state === "Completed" && found.imageUrl ? found.imageUrl : null;
      }
    });
  }

  /** The groups a user is in, with their role in each. */
  async groups(user: number | string): Promise<RobloxMembership[]> {
    const who = id(user, "the user");
    return this.#cached(`groups:${who}`, ROBLOX_CACHE_MS.groups, async () => {
      const answer = await this.#request("groups", `/v2/users/${who}/groups/roles?includeLocked=true`, "groups:user", "a user's groups");
      if (answer.status === 400 || answer.status === 404) return [];
      if (answer.status !== 200) throw this.#failed("a user's groups", answer);
      if (!answer.body || typeof answer.body !== "object" || !Array.isArray((answer.body as { data?: unknown }).data)) {
        throw new HostError("Roblox returned an unexpected response for a user's groups: try again in a minute");
      }
      return ((answer.body as { data: Array<{ group: { id: number; name: string; memberCount: number; hasVerifiedBadge?: boolean }; role: RobloxRole }> }).data).map(entry => ({
        group: { id: entry.group.id, name: entry.group.name, memberCount: entry.group.memberCount, verified: entry.group.hasVerifiedBadge === true },
        role: { id: entry.role.id, name: entry.role.name, rank: entry.role.rank },
      }));
    });
  }

  /** A group, with its roles; null when there is none. */
  async group(group: number | string): Promise<RobloxGroup | null> {
    const which = id(group, "the group");
    return this.#cached(`group:${which}`, ROBLOX_CACHE_MS.group, async () => {
      const [info, roles] = await Promise.all([
        this.#request("groups", `/v2/groups?groupIds=${which}`, "groups:info", "a group"),
        this.#request("groups", `/v1/groups/${which}/roles`, "groups:roles", "a group's roles"),
      ]);
      if (info.status !== 200 && info.status !== 400 && info.status !== 404) throw this.#failed("a group", info);
      if (roles.status !== 200 && roles.status !== 400 && roles.status !== 404) throw this.#failed("a group's roles", roles);
      if (info.status === 200 && (!info.body || typeof info.body !== "object" || !Array.isArray((info.body as { data?: unknown }).data))) {
        throw new HostError("Roblox returned an unexpected response for a group: try again in a minute");
      }
      if (roles.status === 200 && (!roles.body || typeof roles.body !== "object" || !Array.isArray((roles.body as { roles?: unknown }).roles))) {
        throw new HostError("Roblox returned an unexpected response for a group's roles: try again in a minute");
      }
      const raw = (info.body as { data?: Array<{ id: number; name: string; description?: string; owner?: { id: number; type: string } | null; created?: string; hasVerifiedBadge?: boolean }> } | null)?.data?.[0];
      if (!raw || roles.status !== 200) return null;
      return {
        id: raw.id, name: raw.name, description: raw.description ?? "", owner: raw.owner ? { id: raw.owner.id, type: raw.owner.type } : null,
        created: raw.created ?? "", verified: raw.hasVerifiedBadge === true,
        roles: ((roles.body as { roles: RobloxRole[] }).roles).map(role => ({ id: role.id, name: role.name, rank: role.rank, memberCount: role.memberCount ?? 0 })),
      };
    });
  }

  /** An experience by its universe id, or (`place`) by a place's id (the number in its roblox.com/games/ link). */
  async game(game: number | string, options: { place?: boolean } = {}): Promise<RobloxGame | null> {
    let universe = id(game, options.place ? "the place" : "the game");
    if (options.place) {
      const place = universe;
      const found = await this.#cached(`universe:${place}`, ROBLOX_CACHE_MS.universe, async () => {
        const answer = await this.#request("apis", `/universes/v1/places/${place}/universe`, "apis:universe", "a place");
        if (answer.status === 400 || answer.status === 404) return null;
        if (answer.status !== 200) throw this.#failed("a place", answer);
        return (answer.body as { universeId?: number | null }).universeId ?? null;
      });
      if (found === null) return null;
      universe = found;
    }
    return this.#cached(`game:${universe}`, ROBLOX_CACHE_MS.game, async () => {
      const answer = await this.#request("games", `/v1/games?universeIds=${universe}`, "games:info", "a game");
      if (answer.status === 400) return null;
      if (answer.status !== 200) throw this.#failed("a game", answer);
      const raw = (answer.body as { data?: Array<Record<string, any>> }).data?.[0];
      if (!raw) return null;
      return {
        id: raw.id, rootPlaceId: raw.rootPlaceId, name: raw.name, description: raw.description ?? "",
        creator: { id: raw.creator?.id ?? 0, name: raw.creator?.name ?? "", type: raw.creator?.type ?? "" },
        playing: raw.playing ?? 0, visits: raw.visits ?? 0, maxPlayers: raw.maxPlayers ?? 0, favorites: raw.favoritedCount ?? 0,
        created: raw.created ?? "", updated: raw.updated ?? "",
      };
    });
  }

  /** The role `role` names in a group: its rank (a number, 1 to 254) or its name (any case). */
  async role(group: number, role: number | string): Promise<RobloxRole> {
    const found = await this.group(group);
    if (!found) throw new HostError(`there is no Roblox group ${group}`);
    const named = typeof role === "number" ? found.roles.find(entry => entry.rank === role)
      : found.roles.find(entry => entry.name.toLowerCase() === role.trim().toLowerCase()) ?? (/^\d+$/.test(role.trim()) ? found.roles.find(entry => entry.rank === Number(role)) : undefined);
    if (!named) throw new HostError(`group ${group} has no role ${typeof role === "number" ? `of rank ${role}` : `“${role}”`}: its roles are ${found.roles.filter(entry => entry.rank > 0).map(entry => `${entry.name} (${entry.rank})`).join(", ")}`);
    return named;
  }

  /**
   * Give `user` the role `role` (a rank or a role's name) in `group`, through Open Cloud with `apiKey` (a key its owner
   * made for the group, with the group:write permission; `keyName` names it in errors). Their role now is read from the
   * public API first. Never the guest (0) or owner (255) rank. `changed` false: they had it already.
   */
  async setRank(apiKey: string, keyName: string, group: number | string, user: number | string, role: number | string): Promise<RankChange> {
    const where = id(group, "the group"), who = id(user, "the user");
    if (typeof role !== "number" && typeof role !== "string") throw new HostError("role is a rank (1 to 254) or a role's name");
    const to = await this.role(where, role);
    if (to.rank <= 0 || to.rank >= 255) throw new HostError("a bot can't give the guest (0) or owner (255) rank");
    this.forgetGroups(who);
    const now = (await this.groups(who)).find(entry => entry.group.id === where);
    if (!now) throw new HostError(`Roblox user ${who} isn't in group ${where}: they join it first`);
    const from: RobloxRole = now.role;
    if (from.rank >= 255) throw new HostError("a bot can't change the group owner's rank");
    if (from.id === to.id) return { group: where, user: who, from, to, changed: false };
    // Open Cloud takes a user's id in place of their membership's.
    const answer = await this.#request("apis", `/cloud/v2/groups/${where}/memberships/${who}`, `apis:rank:${where}`, "a rank change",
      { method: "PATCH", headers: { "x-api-key": apiKey }, body: { role: `groups/${where}/roles/${to.id}` } }, false);
    this.forgetGroups(who);
    if (answer.status === 401) throw new HostError(`Roblox refused the API key in ${keyName}: it is wrong, expired or revoked. Its owner makes a new one at create.roblox.com (Open Cloud, API keys) and saves it on the bot's page`);
    if (answer.status === 403) throw new HostError(`the API key in ${keyName} may not change ranks in group ${where}: it needs the group:write permission for that group, made by its owner (create.roblox.com, Open Cloud, API keys), and can only give roles below the owner's`);
    if (answer.status !== 200) throw this.#failed("the rank change", answer);
    return { group: where, user: who, from, to, changed: true };
  }
}
