import type pg from "pg";
import type { ChannelInfo, GuildRole, Snowflake } from "../types.ts";

/**
 * What a bot made of the test server in its earlier previews (#225), kept per test data generation in
 * `preview_server`: the roles it made, the channels and threads it made, and the roles it gave people. A preview's
 * Discord host (RecordingDiscordHost) starts from it and records each change as it makes it, so a later run's
 * listRoles has a role an earlier one made, fetchMember the roles it gave, and a send to a channel it made no "isn't
 * added" warning. A reset starts a new generation, which starts from the test server as it is (PREVIEW_ROLES).
 */

/** Rows kept per bot and generation: a bot that makes a role each run stops being remembered past this. */
export const PREVIEW_SERVER_LIMIT = 500;

/**
 * A channel or thread the bot made: what notes call it (`#tickets`, `thread “Ticket 1”`), whether it's a channel, and
 * what kind (getChannel's type; kept since 2026-10-16, a text channel or a thread before).
 */
export interface MadeChannel { id: Snowflake; label: string; channel: boolean; type?: ChannelInfo["type"] }

export interface PreviewServerState {
  roles: GuildRole[];
  channels: MadeChannel[];
  /** The roles given to each person (only the test server's and the bot's own that are still there). */
  members: Record<Snowflake, Snowflake[]>;
  /** Roles taken from the person in the copied server. */
  taken?: Record<Snowflake, Snowflake[]>;
}

/** Where a preview's host records what it changed. */
export interface PreviewServerWrites {
  role(role: GuildRole): Promise<void>;
  roleGone(id: Snowflake): Promise<void>;
  channel(channel: MadeChannel): Promise<void>;
  channelGone(id: Snowflake): Promise<void>;
  member(user: Snowflake, role: Snowflake, has: boolean): Promise<void>;
  taken?(user: Snowflake, role: Snowflake, taken: boolean): Promise<void>;
}

export const EMPTY_SERVER: PreviewServerState = Object.freeze({ roles: [], channels: [], members: {}, taken: {} }) as PreviewServerState;

export class PreviewServer {
  private readonly db: pg.Pool;
  constructor(db: pg.Pool) { this.db = db; }

  /** The generation's roles (in the order made), channels and people's roles; `known` roles are the test server's own. */
  async read(bot: string, generation: number, known: readonly { id: Snowflake }[] = []): Promise<PreviewServerState> {
    const { rows } = await this.db.query("select kind, id, value from preview_server where bot = $1 and generation = $2 order by at, id", [bot, generation]);
    const roles = rows.filter(row => row.kind === "role").map(row => ({ ...row.value, id: row.id }) as GuildRole);
    const there = new Set([...known.map(role => role.id), ...roles.map(role => role.id)]);
    const members: Record<Snowflake, Snowflake[]> = {};
    const taken: Record<Snowflake, Snowflake[]> = {};
    for (const row of rows.filter(row => row.kind === "member")) {
      const [user, role] = String(row.id).split(":");
      if (user && role && there.has(role)) ((row.value.taken === true ? taken : members)[user] ??= []).push(role);
    }
    const channels = rows.filter(row => row.kind === "channel").map(row => ({ id: row.id, label: String(row.value.label), channel: row.value.channel === true, ...(row.value.type ? { type: row.value.type } : {}) }));
    return { roles, channels, members, taken };
  }

  /** What a preview's host writes to: this generation's. */
  writes(bot: string, generation: number): PreviewServerWrites {
    const put = (kind: string, id: string, value: unknown) => this.db.query(`
      insert into preview_server (bot, generation, kind, id, value)
      select $1, $2, $3, $4, $5 where (select count(*) from preview_server where bot = $1 and generation = $2) < $6
      on conflict (bot, generation, kind, id) do update set value = excluded.value`, [bot, generation, kind, id, JSON.stringify(value), PREVIEW_SERVER_LIMIT]).then(() => {});
    const gone = (kind: string, id: string) => this.db.query("delete from preview_server where bot = $1 and generation = $2 and kind = $3 and id = $4", [bot, generation, kind, id]).then(() => {});
    return {
      role: ({ id, ...role }) => put("role", id, role),
      roleGone: id => gone("role", id),
      channel: ({ id, label, channel, type }) => put("channel", id, { label, channel, ...(type ? { type } : {}) }),
      channelGone: id => gone("channel", id),
      taken: (user, role, taken) => taken ? put("member", `${user}:${role}`, { taken: true }) : gone("member", `${user}:${role}`),
      member: (user, role, has) => has ? put("member", `${user}:${role}`, {}) : gone("member", `${user}:${role}`),
    };
  }

  /** A generation's, once reset away from. */
  async drop(bot: string, generation: number) {
    await this.db.query("delete from preview_server where bot = $1 and generation = $2", [bot, generation]);
    await this.db.query("delete from preview_server_commands where bot_id = $1 and generation = $2", [bot, generation]);
  }
}
