/**
 * One message posted as a bot from the server, not from its code: a bot's hello (src/api/first-users.ts). It goes as
 * the bot would post it in that channel: through its own app, or on the shared app as camelBot, or as its webhook
 * persona where other camel bots share the server (personas.ts). It is recorded as the bot's message (discord_sent), so
 * replies to it reach the bot. It mentions no one: never @everyone, @here, a role or a person.
 *
 * Before posting, the app's role must be allowed to view the channel and send there (in a thread, send in threads),
 * from the server's roles, the app's member and the channel's overwrites (reach.ts): otherwise nothing is sent, and the
 * result says what it lacks.
 */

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
  directory: { bot(id: string): Promise<{ app?: string | null } | null>; recordSent(bot: string, channel: Snowflake, message: Snowflake, depth?: number): Promise<void> };
  personas?: Pick<Personas, "persona" | "send">;
}

/** Posted (the message's id), or refused before anything was sent: what the app's role lacks there, by Discord's names. */
export type PostResult = { posted: Snowflake; guild: Snowflake | null } | { refused: string[] };

const NONE = { parse: [] as string[] };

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

interface RawChannel { id: Snowflake; type: number; guild_id?: Snowflake; parent_id?: Snowflake | null; permission_overwrites?: RawOverwrite[] }

const viewRefused = (error: unknown) => error instanceof DiscordApiError && (error.status === 403 || error.code === 50001);

/** What the app's member lacks to post in `channel`: View Channel, then Send Messages (Send Messages in Threads in a thread). */
async function lacking(rest: DiscordRest, self: Snowflake, channel: RawChannel): Promise<string[]> {
  const guild = channel.guild_id;
  if (!guild) return [];
  const thread = THREAD_TYPES.has(channel.type);
  const overwrites = thread && channel.parent_id
    ? (await rest.get<RawChannel>(`/channels/${channel.parent_id}`)).permission_overwrites ?? []
    : channel.permission_overwrites ?? [];
  const [roles, member] = await Promise.all([rest.get<RawRole[]>(`/guilds/${guild}/roles`), rest.get<{ roles: Snowflake[] }>(`/guilds/${guild}/members/${self}`)]);
  const allowed = channelPermissions(guild, roles, { id: self, roles: member.roles }, overwrites);
  const send: [bigint, string] = thread ? [Permissions.SEND_MESSAGES_IN_THREADS, "Send Messages in Threads"] : [Permissions.SEND_MESSAGES, "Send Messages"];
  if (!(allowed & Permissions.VIEW_CHANNEL)) return ["View Channel", send[1]];
  return allowed & send[0] ? [] : [send[1]];
}

/** Post `content` in `channel` as `bot`, once, mentioning no one; refused (nothing sent) when its app can't post there. */
export async function postAsBot(deps: PostAsDeps, bot: string, channel: Snowflake, content: string): Promise<PostResult> {
  const app = (await deps.directory.bot(bot))?.app ?? null;
  let rest = deps.rest, self: Snowflake;
  if (app) {
    if (!deps.apps) throw new Error("Own Discord apps aren't set up on this server");
    const client = await deps.apps.client(app);
    rest = client.rest;
    self = client.botUserId;
  } else {
    self = await selfOf(rest);
  }
  let found: RawChannel;
  try { found = await rest.get<RawChannel>(`/channels/${channel}`); }
  catch (error) {
    if (viewRefused(error)) return { refused: ["View Channel", "Send Messages"] };
    throw error;
  }
  const missing = await lacking(rest, self, found);
  if (missing.length) return { refused: missing };
  const guild = found.guild_id ?? null;
  const body = { content, allowed_mentions: NONE };
  const persona = !app && deps.personas ? await deps.personas.persona(bot, guild, channel) : null;
  if (persona) {
    const id = await deps.personas!.send(persona, body);
    if (id) return { posted: id, guild };
  }
  let sent: { id: Snowflake };
  try { sent = await rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { body }); }
  catch (error) {
    // Its role changed between the check and the post.
    if (error instanceof DiscordApiError && error.code === 50013) return { refused: [THREAD_TYPES.has(found.type) ? "Send Messages in Threads" : "Send Messages"] };
    if (viewRefused(error)) return { refused: ["View Channel", "Send Messages"] };
    throw error;
  }
  await deps.directory.recordSent(bot, channel, sent.id);
  return { posted: sent.id, guild };
}
