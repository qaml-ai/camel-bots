import type { ChannelInfo, GuildRole, ServerInfo, Snowflake } from "../types.ts";

/**
 * Test channels that copy a real server (docs/test-server-copy.md): which server a bot's test channel copies, and the
 * copy itself, read through the bot's app with the live host's own calls and mappers, so a preview sees what the live
 * bot would. Copies are kept 30 seconds per app and server on a node, never stored.
 */

/** How long a node keeps a copy before reading the server again. */
export const COPY_TTL_MS = 30_000;

/** What a test channel copies of a real server. */
export interface ServerCopy {
  guild: Snowflake;
  /** As live getServer gives it. */
  server: ServerInfo;
  /** As live listChannels gives them: the channels the app can view. */
  channels: ChannelInfo[];
  /** As live listRoles gives them: highest first, @everyone last. */
  roles: GuildRole[];
  /** The app's own highest role, as live botRole gives it; null when it has none. */
  botRole: { id: Snowflake; name: string; position: number } | null;
  /** The person's own roles there; null when they aren't in it. */
  ownerRoles: Snowflake[] | null;
  /** When it was read (ms). */
  readAt: number;
}

/** Which server a bot's test channel copies. `chosen`: the person picked it, rather than it being worked out. */
export type CopySource =
  | { kind: "copy"; guild: Snowflake; name: string; iconUrl: string | null; chosen: boolean }
  /** `problem`: a copy that couldn't be made, in words for the person ("camelBot isn't in Cozy Corner anymore"). */
  | { kind: "made-up"; chosen: boolean; problem?: string };

/** A server the person could copy: `ready` when the bot's app is in it, else `addUrl`, Discord's screen to add it. */
export interface CopyChoice { guild: Snowflake; name: string; iconUrl: string | null; ready: boolean; addUrl?: string }

export interface ServerCopies {
  /** Which server the bot's test channel copies: the person's pick, else worked out (docs/test-server-copy.md). */
  source(owner: string, bot: string): Promise<CopySource>;
  /** The copy for a preview run, or null for the made-up server (then `source` says why, when a copy failed). */
  read(owner: string, bot: string): Promise<{ source: CopySource; copy: ServerCopy | null }>;
  /**
   * Pick a server (null: the made-up server). Refuses one the bot's app isn't in. Drops what earlier tests made of the
   * old server (PreviewServer.drop, the current generation); the test database stays.
   */
  choose(owner: string, bot: string, guild: Snowflake | null): Promise<CopySource>;
  /** Servers the person's bots are in that the bot's app is in too, most used first: camel-builder's question offers them. */
  known(owner: string, bot: string): Promise<CopyChoice[]>;
  /** The servers the person manages (from their sign-in), each ready or with its add link: the web picker's. */
  choices(owner: string, bot: string, managed: ReadonlyArray<{ id: string; name: string; icon: string | null }>): Promise<CopyChoice[]>;
}
