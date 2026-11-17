/**
 * One message posted as a bot from the server, not from its code: a bot's hello (src/api/first-users.ts). It goes as
 * the bot would post it in that channel: through its own app, or on the shared app as camelBot, or as its webhook
 * persona where other camel bots share the server (personas.ts). It is recorded as the bot's message (discord_sent), so
 * replies to it reach the bot. It mentions no one: never @everyone, @here, a role or a person.
 *
 * Only where the bot is added, as its own code may post (host.ts `#place`): one of its channels, a thread under one, or
 * any channel of a server where it hears every channel. On the shared app, other owners' bots' channels are camelBot's
 * too, so this is checked here, right before sending, whatever the caller checked. Then the app's role must be allowed
 * to view the channel and send there (in a thread, send in threads), from the server's roles, the app's member and the
 * channel's overwrites (reach.ts). Otherwise nothing is sent, and the result says why. Its nonce (Discord enforces it
 * for a few minutes, and personas.ts finds a message sent with it for good) makes the same post sent twice one message:
 * the same post is the caller's `scope` (a hello's claim), so the same words posted again later are a new message, never
 * the link to an earlier one that may be deleted.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Snowflake } from "../types.ts";
import { Permissions, THREAD_TYPES } from "./api.ts";
import type { AppClient } from "./apps.ts";
import type { Personas } from "./personas.ts";
import { channelPermissions, type RawOverwrite, type RawRole } from "./reach.ts";
import { DiscordApiError, type DiscordRest } from "./rest.ts";

export interface PostAsDeps {
  /** The shared app's REST client. */
  rest: DiscordRest;
  /** Own apps' clients (DiscordApps.client); without them, a bot on its own app can't post. */
  apps?: { client(applicationId: Snowflake): Promise<Pick<AppClient, "rest" | "botUserId">> };
  directory: {
    requireUnblocked?(bot: string): Promise<void>;
    bot(id: string): Promise<{ app?: string | null } | null>;
    recordSent(bot: string, channel: Snowflake, message: Snowflake, depth?: number): Promise<void>;
    isBoundChannel(bot: string, channel: Snowflake): Promise<boolean>;
    allChannelGuilds(bot: string): Promise<Snowflake[]>;
  };
  personas?: Pick<Personas, "persona" | "send">;
}

/**
 * Posted (the message's id), or nothing sent: refused, what the app's role lacks there, by Discord's names; or it
 * can't post there at all (`cannot`): the bot isn't added there, it isn't a channel messages go in (a forum, a
 * category), or its app isn't in that server.
 */
export type PostResult = { posted: Snowflake; guild: Snowflake | null } | { refused: string[] } | { cannot: "not_added" | "not_text" | "not_in_server" };

const NONE = { parse: [] as string[] };

/** Channels a message can be posted in: text, announcement, a voice or stage channel's chat, and threads. */
const POSTABLE = new Set([0, 5, 2, 13, ...THREAD_TYPES]);

/** The shared app's own user id, asked once per client. */
const selves = new WeakMap<DiscordRest, Promise<Snowflake>>();
function selfOf(rest: DiscordRest): Promise<Snowflake> {
  let self = selves.get(rest);
  if (!self) {
    self = rest.get<{ id: Snowflake }>("/users/@me").then(user => user.id);
    self.catch(() => selves.delete(rest));
    selves.set(rest, self);
  }
  return self;
}

export interface RawChannel { id: Snowflake; type: number; name?: string; guild_id?: Snowflake; parent_id?: Snowflake | null; permission_overwrites?: RawOverwrite[] }

const viewRefused = (error: unknown) => error instanceof DiscordApiError && (error.status === 403 || error.code === 50001);
/** The server or the app's member there is gone: Unknown Guild, Unknown Member, or no access to the server. */
const notInServer = (error: unknown) => error instanceof DiscordApiError && (error.status === 404 || error.status === 403);

/** The REST client a bot posts with (its own app's, else the shared one) and that app's user id. */
async function clientOf(deps: PostAsDeps, bot: string): Promise<{ app: Snowflake | null; rest: DiscordRest; self: () => Promise<Snowflake> }> {
  const app = (await deps.directory.bot(bot))?.app ?? null;
  if (!app) return { app: null, rest: deps.rest, self: () => selfOf(deps.rest) };
  if (!deps.apps) throw new Error("Own Discord apps aren't set up on this server");
  const client = await deps.apps.client(app);
  return { app, rest: client.rest, self: async () => client.botUserId };
}

/** A channel or thread as the bot's app sees it, or null when it can't (no such channel, or not one it may view). */
export async function channelAs(deps: PostAsDeps, bot: string, channel: Snowflake): Promise<RawChannel | null> {
  const { rest } = await clientOf(deps, bot);
  try { return await rest.get<RawChannel>(`/channels/${channel}`); }
  catch (error) {
    if (error instanceof DiscordApiError && error.status < 500) return null;
    throw error;
  }
}

/** Whether the bot is added where `channel` is: one of its channels, a thread under one, or a server where it hears every channel. */
async function added(deps: PostAsDeps, bot: string, channel: RawChannel): Promise<boolean> {
  if (await deps.directory.isBoundChannel(bot, channel.id)) return true;
  const parent = THREAD_TYPES.has(channel.type) ? channel.parent_id ?? null : null;
  if (parent && await deps.directory.isBoundChannel(bot, parent)) return true;
  return !!channel.guild_id && (await deps.directory.allChannelGuilds(bot)).includes(channel.guild_id);
}

/** What the app's member lacks to post in `channel`: View Channel, then Send Messages (Send Messages in Threads in a thread). */
async function lacking(rest: DiscordRest, self: Snowflake, channel: RawChannel & { guild_id: Snowflake }): Promise<string[] | "not_in_server"> {
  const guild = channel.guild_id;
  const thread = THREAD_TYPES.has(channel.type);
  const send: [bigint, string] = thread ? [Permissions.SEND_MESSAGES_IN_THREADS, "Send Messages in Threads"] : [Permissions.SEND_MESSAGES, "Send Messages"];
  let overwrites = channel.permission_overwrites ?? [];
  if (thread && channel.parent_id) {
    try { overwrites = (await rest.get<RawChannel>(`/channels/${channel.parent_id}`)).permission_overwrites ?? []; }
    catch (error) {
      if (viewRefused(error)) return ["View Channel", send[1]];
      throw error;
    }
  }
  let roles: RawRole[], member: { roles: Snowflake[] };
  try { [roles, member] = await Promise.all([rest.get<RawRole[]>(`/guilds/${guild}/roles`), rest.get<{ roles: Snowflake[] }>(`/guilds/${guild}/members/${self}`)]); }
  catch (error) {
    if (notInServer(error)) return "not_in_server";
    throw error;
  }
  const allowed = channelPermissions(guild, roles, { id: self, roles: member.roles }, overwrites);
  if (!(allowed & Permissions.VIEW_CHANNEL)) return ["View Channel", send[1]];
  return allowed & send[0] ? [] : [send[1]];
}

/**
 * The post's nonce: the same bot, channel, words and `scope` make the same one, so a second send of it is the first
 * message. Without a scope, each call's own.
 */
export const postNonce = (bot: string, channel: Snowflake, content: string, scope: string) =>
  createHash("sha256").update(`post-as\n${bot}\n${channel}\n${content}\n${scope}`).digest("base64url").slice(0, 25);

/**
 * Post `content` in `channel` as `bot`, once, mentioning no one; nothing sent when it may not post there, saying why.
 * `scope`: what makes it one post (a hello's claim), for its nonce; without it, this call alone.
 */
export async function postAsBot(deps: PostAsDeps, bot: string, channel: Snowflake, content: string, scope: string = randomUUID()): Promise<PostResult> {
  await deps.directory.requireUnblocked?.(bot);
  const { app, rest, self } = await clientOf(deps, bot);
  const bound = await deps.directory.isBoundChannel(bot, channel);
  let found: RawChannel;
  try { found = await rest.get<RawChannel>(`/channels/${channel}`); }
  catch (error) {
    // Not one it can view: only one of its own channels is told so (another may not be the bot's at all).
    if (viewRefused(error)) return bound ? { refused: ["View Channel", "Send Messages"] } : { cannot: "not_added" };
    if (error instanceof DiscordApiError && error.status === 404) return { cannot: "not_added" };
    throw error;
  }
  if (!found.guild_id || !(bound || await added(deps, bot, found))) return { cannot: "not_added" };
  if (!POSTABLE.has(found.type)) return { cannot: "not_text" };
  const missing = await lacking(rest, await self(), found as RawChannel & { guild_id: Snowflake });
  if (missing === "not_in_server") return { cannot: missing };
  if (missing.length) return { refused: missing };
  const guild = found.guild_id;
  const body = { content, allowed_mentions: NONE };
  const nonce = postNonce(bot, channel, content, scope);
  const persona = !app && deps.personas ? await deps.personas.persona(bot, guild, channel) : null;
  if (persona) {
    const id = await deps.personas!.send(persona, body, undefined, nonce);
    if (id) return { posted: id, guild };
  }
  let sent: { id: Snowflake };
  try { sent = await rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { body: { ...body, nonce, enforce_nonce: true } }); }
  catch (error) {
    // Its role changed between the check and the post.
    if (error instanceof DiscordApiError && error.code === 50013) return { refused: [THREAD_TYPES.has(found.type) ? "Send Messages in Threads" : "Send Messages"] };
    if (viewRefused(error)) return { refused: ["View Channel", "Send Messages"] };
    throw error;
  }
  await deps.directory.recordSent(bot, channel, sent.id);
  return { posted: sent.id, guild };
}
