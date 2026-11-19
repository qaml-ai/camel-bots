/**
 * Webhook personas (docs/discord-ui.md, "Several camel bots in one server"; migrations/082_persona_webhooks.sql).
 *
 * Every camel bot on the shared app is one Discord member per server: one name, one picture, one @. In a server with
 * two or more of them, people saw two answers from "pippy" when pippy and grumble both spoke. So there a bot's channel
 * messages go through a webhook the app owns, with the bot's name (its server profile's display name, else its name)
 * and picture (its profile's, else the one uploaded in Camel, else camel's) on each message. In a server with one camel
 * bot nothing changes: the member already shows that bot's look (server-profiles.ts) and a webhook would only lose real
 * replies. Bots under their own app, DMs and interaction responses never use one.
 *
 * - One webhook per channel, made on the first message there and shared by the bots that post in it (Discord allows 15
 *   per channel); a thread's messages go through its parent's, with `thread_id`. Found deleted (Unknown Webhook) it is
 *   forgotten and made again. Before making one, the channel's webhooks are listed and one of the app's is reused.
 * - Making one needs Manage Webhooks. Refused (or the channel is full, or of a kind without webhooks), the channel is
 *   remembered as refused for 6 hours (or until the app's roles change there), its messages go as the app meanwhile,
 *   and the bot's logs say so once.
 * - A webhook message can't be a Discord reply (no message_reference): a reply's text starts with a line linking the
 *   message it answers and naming its author instead. A webhook message can't be edited or deleted by the app's user:
 *   edits and deletes go through the webhook (discord_sent.webhook says which). The app's own webhooks may carry
 *   buttons and selects (`with_components`); their interactions come to the app as any other, routed by custom id.
 * - discord_sent records each one as the bot's, so replies to it and @mentions after it route to that bot
 *   (messages.ts), and with the handler's nonce, which Discord doesn't enforce for webhooks.
 * - Messages from webhooks reach only bots with `hearBots`, never the persona's own bot, within hear-bots.ts's limits
 *   against loops (discord_sent.depth carries each message's chain depth).
 */

import type { Db, Sql } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { MessageFlags, isSnowflake } from "./api.ts";
import { grantUrl } from "./install.ts";
import { DiscordApiError, type DiscordRest, type RequestOptions } from "./rest.ts";
import { pictureUrl, sharedAppPermissions } from "./server-profiles.ts";
import type { ThreadMap } from "./threads.ts";
import type { DiscordMessagePayload } from "./validate.ts";
import type { TokenVault } from "./vault.ts";

/**
 * What a persona's requests carry: an observer (the event's `spent`), or that and whose they are, for the guard on
 * Discord's refusals (`who`, `actor`: invalid-requests.ts).
 */
export type Via = RequestOptions["observe"] | Pick<RequestOptions, "observe" | "who" | "actor">;
const viaOf = (via: Via | undefined): Pick<RequestOptions, "observe" | "who" | "actor"> => typeof via === "function" ? { observe: via } : via ?? {};

export const PERSONA_LIMITS = Object.freeze({
  /** Camel bots on the shared app a server must have for its bots to post as personas. */
  bots: 2,
  /** How long a channel where Discord refused a webhook goes on as the app before it is tried again. */
  retryRefusedMs: 6 * 60 * 60_000,
  /** Discord's limit on a webhook message's text. */
  content: 2_000,
});

/** What the webhook made by the app is called in a channel's integrations (each message carries its bot's name). */
const WEBHOOK_NAME = "camel bots";
/** Discord refuses a webhook username containing these. */
const FORBIDDEN_NAME = /discord|clyde/i;

/** A bot's look in a server and the webhook it posts through there. */
export interface Persona {
  bot: string;
  guild: Snowflake;
  webhook: Snowflake;
  token: string;
  /** The webhook's channel; `thread` when the message goes in one of its threads. */
  channel: Snowflake;
  thread: Snowflake | null;
  username: string;
  avatarUrl: string;
}

type Refusal = "permission" | "full" | "unavailable";
type Body = Omit<DiscordMessagePayload, "files">;
type Files = DiscordMessagePayload["files"];

export interface PersonaOptions {
  db: Db;
  /** The shared app's REST client and application id: its webhooks are made with them. */
  rest: DiscordRest;
  applicationId: Snowflake;
  /** Seals webhooks' tokens at rest. */
  vault: TokenVault;
  /** Where bots' pictures are served (`/bot-pictures/…`), which Discord fetches for each message's avatar. */
  publicUrl: string;
  /** Thread parents (the gateway's). */
  threads?: ThreadMap;
  now?: () => number;
}

/** A webhook's token's vault key: bound to its id, so a sealed token copied to another row doesn't open. */
const sealKey = (webhook: Snowflake) => `webhook:${webhook}`;

const refusalOf = (error: unknown): Refusal | null => {
  if (!(error instanceof DiscordApiError) || error.status === 429 || error.status >= 500) return null;
  if (error.status === 403) return "permission";
  if (error.code === 30007) return "full";
  return "unavailable";
};

/** A webhook Discord no longer knows (deleted in the server's settings, or its channel gone). */
const gone = (error: unknown) => error instanceof DiscordApiError && (error.code === 10015 || error.status === 401);

export class Personas {
  readonly #o: PersonaOptions;
  /** Webhooks being made, by channel: one request per channel at a time on this node. */
  readonly #making = new Map<Snowflake, Promise<{ webhook: Snowflake; token: string } | null>>();

  constructor(options: PersonaOptions) {
    this.#o = options;
  }

  #now() { return (this.#o.now ?? Date.now)(); }

  /**
   * How `bot` posts a message in `channel` of `guild`: as a persona, or null for as the app (a DM, an own app, a
   * server with one camel bot, or a channel refused). `guild` may be worked out only when needed (a channel other than
   * the event's): not for a bot in no server with another camel bot. `warn` is told once when Discord refuses the
   * channel a webhook.
   */
  async persona(bot: string, guild: Snowflake | null | (() => Promise<Snowflake | null>), channel: Snowflake, warn?: (message: string) => void, observe?: Via): Promise<Persona | null> {
    if (guild === null) return null;
    // The servers where it has company: two or more camel bots on the shared app.
    const { rows: [look] } = await this.#o.db.query(`
      select d.app, d.name, p.display_name, p.avatar_hash, a.picture_hash,
        array(select g.guild from discord_bindings g where g.bot = d.bot and
          (select count(*) from discord_bindings o join discord_bots s using (bot) where o.guild = g.guild and s.app is null) >= $2) as crowded
      from discord_bots d left join bot_profiles p using (bot) left join app_bots a using (bot) where d.bot = $1`, [bot, PERSONA_LIMITS.bots]);
    if (!look || look.app || !look.crowded.length) return null;
    const where = typeof guild === "function" ? await guild() : guild;
    if (!where || !look.crowded.includes(where)) return null;
    const parent = (await this.#o.threads?.parentOf(channel, observe ? this.#o.rest.within(viaOf(observe)) : this.#o.rest)) ?? null;
    const home = parent ?? channel;
    const name = look.display_name && !FORBIDDEN_NAME.test(look.display_name) ? look.display_name : look.name;
    const hook = await this.#hook(home, where, name, warn, observe);
    if (!hook) return null;
    const picture = pictureUrl(bot, look.avatar_hash ?? look.picture_hash ?? null);
    return {
      bot, guild: where, ...hook, channel: home, thread: parent ? channel : null, username: name,
      avatarUrl: new URL(picture ?? "/apple-touch-icon.png", this.#o.publicUrl).toString(),
    };
  }

  /** The channel's webhook: its row's, else one made (or one of the app's found there), else null when refused. */
  async #hook(channel: Snowflake, guild: Snowflake, name: string, warn?: (message: string) => void, observe?: Via): Promise<{ webhook: Snowflake; token: string } | null> {
    const { rows: [row] } = await this.#o.db.query("select webhook, token, refused_at from discord_webhooks where channel = $1", [channel]);
    if (row?.webhook) return { webhook: row.webhook, token: await this.#o.vault.open(sealKey(row.webhook), row.token) };
    if (row?.refused_at && this.#now() - row.refused_at.getTime() < PERSONA_LIMITS.retryRefusedMs) return null;
    let making = this.#making.get(channel);
    if (!making) {
      making = this.#make(channel, guild, name, warn, observe).finally(() => this.#making.delete(channel));
      this.#making.set(channel, making);
    }
    return making;
  }

  /** Its refusal is remembered in discord_webhooks (until `rolesChanged`), so not by the guard too (`remember: false`). */
  async #make(channel: Snowflake, guild: Snowflake, name: string, warn?: (message: string) => void, observe?: Via): Promise<{ webhook: Snowflake; token: string } | null> {
    const { rest, applicationId, db, vault } = this.#o;
    let made: { id: Snowflake; token: string };
    try {
      const listed = await rest.get<Array<{ id: Snowflake; token?: string; application_id?: Snowflake | null }>>(`/channels/${channel}/webhooks`, { ...viaOf(observe), remember: false });
      const ours = listed.find(hook => hook.application_id === applicationId && isSnowflake(hook.id) && typeof hook.token === "string");
      made = ours ? { id: ours.id, token: ours.token! } : await rest.post<{ id: Snowflake; token: string }>(`/channels/${channel}/webhooks`, { body: { name: WEBHOOK_NAME }, reason: "camel bots post here under their own names", ...viaOf(observe), remember: false });
    } catch (error) {
      const refused = refusalOf(error);
      if (!refused) throw error;
      const { rowCount } = await db.query(`
        insert into discord_webhooks (channel, guild, refused, refused_at) values ($1, $2, $3, now())
        on conflict (channel) do update set refused = excluded.refused, refused_at = now(), webhook = null, token = null
          where discord_webhooks.webhook is null`, [channel, guild, refused]);
      if (rowCount) {
        console.log(JSON.stringify({ type: "persona_refused", guild, channel, refused }));
        warn?.(refusedMessage(refused, name, channel, grantUrl(applicationId, guild, await sharedAppPermissions(db, guild))));
      }
      return null;
    }
    const sealed = await vault.seal(sealKey(made.id), made.token);
    const { rows: [kept] } = await db.query(`
      insert into discord_webhooks (channel, guild, webhook, token) values ($1, $2, $3, $4)
      on conflict (channel) do update set webhook = excluded.webhook, token = excluded.token, refused = null, refused_at = null
        where discord_webhooks.webhook is null
      returning webhook`, [channel, guild, made.id, sealed]);
    if (kept) return { webhook: made.id, token: made.token };
    // Another node made one first: use its, and take ours away.
    const { rows: [theirs] } = await db.query("select webhook, token from discord_webhooks where channel = $1", [channel]);
    await rest.delete(`/webhooks/${made.id}`, viaOf(observe)).catch(() => {});
    return theirs?.webhook ? { webhook: theirs.webhook, token: await vault.open(sealKey(theirs.webhook), theirs.token) } : null;
  }

  /** Forget a webhook Discord no longer knows: the next message in its channel makes another. */
  async #forget(webhook: Snowflake): Promise<void> {
    await this.#o.db.query("delete from discord_webhooks where webhook = $1", [webhook]);
  }

  /**
   * Post `body` (a channel message's, without a reply reference) as `persona`, and record it as its bot's. A retried
   * handler's message (the same `nonce`) is found rather than posted again. Returns null when it can't be posted as
   * the persona (Discord refused the webhook message): post it as the app instead. A 5xx or a timeout throws, as the
   * message may have been posted. `depth`: its chain depth (hear-bots.ts).
   */
  async send(persona: Persona, body: Body, files?: Files, nonce?: string, depth = 1, observe?: Via): Promise<Snowflake | null> {
    const { db } = this.#o;
    if (nonce) {
      const { rows: [earlier] } = await db.query("select message from discord_sent where nonce = $1", [nonce]);
      if (earlier) return earlier.message;
    }
    const target = persona.thread ?? persona.channel;
    let current = persona;
    for (let attempt = 0; ; attempt++) {
      try {
        const sent = await this.#execute(current, body, files, observe);
        await db.query(
          "insert into discord_sent (channel, message, bot, webhook, nonce, depth) values ($1, $2, $3, $4, $5, $6) on conflict do nothing",
          [target, sent.id, persona.bot, current.webhook, nonce ?? null, depth === 1 ? null : depth],
        );
        return sent.id;
      } catch (error) {
        if (gone(error) && attempt === 0) {
          await this.#forget(current.webhook);
          const again = await this.#hook(current.channel, current.guild, current.username, undefined, observe);
          if (!again) return null;
          current = { ...current, ...again };
          continue;
        }
        if (refusalOf(error) || gone(error)) {
          console.log(JSON.stringify({ type: "persona_send_refused", bot: persona.bot, channel: target, error: (error as Error).message }));
          return null;
        }
        throw error;
      }
    }
  }

  async #execute(persona: Persona, body: Body, files: Files, observe?: Via): Promise<{ id: Snowflake }> {
    // The host enforces mentionable server roles for explicit pingRoles. Its manifest-wide role and everyone
    // parsing never reaches persona sends; keep the checked allowed_mentions on the webhook body.
    const { message_reference: _, ...rest } = body;
    return this.#o.rest.post<{ id: Snowflake }>(`/webhooks/${persona.webhook}/${persona.token}`, {
      auth: false, ownWebhook: true, ...viaOf(observe),
      query: { wait: true, with_components: true, ...(persona.thread ? { thread_id: persona.thread } : {}) },
      body: { ...rest, username: persona.username, avatar_url: persona.avatarUrl },
      ...(files?.length ? { files } : {}),
    });
  }

  /** The webhook a message went through (null: the app posted it, or it isn't known). */
  async webhookOf(channel: Snowflake, message: Snowflake): Promise<Snowflake | null> {
    const { rows: [row] } = await this.#o.db.query("select webhook from discord_sent where channel = $1 and message = $2", [channel, message]);
    return row?.webhook ?? null;
  }

  /** The webhook path and query for a message of `webhook`'s in `channel` (its own, or one of its threads). */
  async #message(webhook: Snowflake, channel: Snowflake, message: Snowflake): Promise<{ path: string; query: Record<string, string> }> {
    const { rows: [row] } = await this.#o.db.query("select channel, token from discord_webhooks where webhook = $1", [webhook]);
    if (!row?.token) throw new PersonaGone();
    const token = await this.#o.vault.open(sealKey(webhook), row.token);
    return { path: `/webhooks/${webhook}/${token}/messages/${message}`, query: row.channel === channel ? {} : { thread_id: channel } };
  }

  /** Edit a message a bot posted through `webhook`. Throws PersonaGone when the webhook is. */
  async edit(webhook: Snowflake, channel: Snowflake, message: Snowflake, body: Body, files?: Files, observe?: Via): Promise<void> {
    const { path, query } = await this.#message(webhook, channel, message);
    try {
      await this.#o.rest.patch(path, { auth: false, ownWebhook: true, query: { ...query, with_components: "true" }, body, ...(files?.length ? { files } : {}), ...viaOf(observe) });
    } catch (error) {
      if (gone(error)) { await this.#forget(webhook); throw new PersonaGone(); }
      throw error;
    }
  }

  /** Delete a message a bot posted through `webhook` (already gone is as good). Throws PersonaGone when the webhook is. */
  async delete(webhook: Snowflake, channel: Snowflake, message: Snowflake, observe?: Via): Promise<void> {
    const { path, query } = await this.#message(webhook, channel, message);
    try {
      await this.#o.rest.delete(path, { auth: false, ownWebhook: true, query, ...viaOf(observe) });
    } catch (error) {
      if (gone(error)) { await this.#forget(webhook); throw new PersonaGone(); }
      if (!(error instanceof DiscordApiError && error.code === 10008)) throw error;
    }
  }

}

/**
 * The app's roles, or their permissions, may have changed in a server (the gateway, through the directory's
 * `rolesChanged`): its channels refused a webhook are tried again on their next message.
 */
export async function retryRefusedWebhooks(db: Db | Sql, guild: Snowflake): Promise<void> {
  await db.query("delete from discord_webhooks where guild = $1 and webhook is null", [guild]);
}

/** A webhook message whose webhook was deleted: Discord lets no one but a moderator change it now. */
export class PersonaGone extends Error {
  constructor() {
    super("that message was posted through a webhook that has since been deleted, so it can't be changed");
    this.name = "PersonaGone";
  }
}

/** What a bot's logs say once when its messages in a channel go as camel because Discord refused a webhook there. */
export function refusedMessage(refused: Refusal, name: string, channel: Snowflake, grant: string): string {
  const why = refused === "permission"
    ? `camel doesn't have Manage Webhooks there. Grant it to show each bot's own name and picture: ${grant}`
    : refused === "full" ? "that channel already has Discord's 15 webhooks." : "Discord doesn't allow webhooks in that channel.";
  return `this server has several camel bots, so ${name}'s messages show under its own name, but in <#${channel}> they show as camel for now: ${why}`;
}

/**
 * The line a persona's reply starts with, as it can't be a Discord reply: a link to the message it answers, and its
 * author named (pinged as a reply would, when the message lets it mention users). Null when it doesn't fit: a layout
 * message has no text, and text near Discord's limit stays as it is.
 */
export function replyLine(guild: Snowflake, channel: Snowflake, message: Snowflake, author: Snowflake | null): string {
  return `-# ↪ [replying to](https://discord.com/channels/${guild}/${channel}/${message})${author ? ` <@${author}>` : ""}`;
}

/** A reply's body as a persona posts it: its reply line on top, when it fits. */
export function asPersonaReply(body: Body, line: string): Body {
  const { message_reference: _, ...rest } = body;
  if (((rest.flags ?? 0) & MessageFlags.IS_COMPONENTS_V2) !== 0) return rest;
  const content = rest.content ? `${line}\n${rest.content}` : line;
  return content.length > PERSONA_LIMITS.content ? rest : { ...rest, content };
}
