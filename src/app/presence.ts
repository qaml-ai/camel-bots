/**
 * ctx.discord.getPresence across nodes. Members' presences are kept only in the memory of the gateway node holding the
 * app's connection (src/discord/presences.ts), so a bot running elsewhere asks it: this node first, then each live node
 * that may hold it (app_nodes.gateway; gateway-nodes.ts), over /internal/presence, as voice joins go. Nothing is stored.
 */

import type { MemberPresence, Snowflake } from "../types.ts";
import { HostError, isSnowflake } from "../discord/index.ts";
import { INTERNAL_SECRET_HEADER } from "./dispatcher.ts";
import { gatewayNodes } from "./gateway-nodes.ts";
import type pg from "pg";

/** What /internal/presence takes. */
export interface PresenceRequest { app: Snowflake; guild: Snowflake; user: Snowflake }
type PresenceAnswer = { ok: true; presence: MemberPresence } | { ok: false; error: string } | { notHere: true };

export interface PresenceReaderOptions {
  db: Pick<pg.Pool, "query">;
  node: string;
  internalSecret: string;
  sharedAppId: Snowflake;
  /** A member's presence on a connection this node holds live; null when it doesn't hold it. Throws HostError. */
  local(app: Snowflake, guild: Snowflake, user: Snowflake): Promise<MemberPresence> | null;
  /** For forwarding to other nodes (tests). */
  fetch?: typeof globalThis.fetch;
}

export class PresenceReader {
  readonly #options: PresenceReaderOptions;

  constructor(options: PresenceReaderOptions) {
    this.#options = options;
  }

  /** A member's presence, from whichever node holds the app's connection. Throws HostError saying why it can't. */
  async read(app: Snowflake, guild: Snowflake, user: Snowflake): Promise<MemberPresence> {
    const request = { app, guild, user };
    const here = await this.handle(request);
    if (!("notHere" in here)) return answer(here);
    for (const node of await gatewayNodes(this.#options.db, this.#options.node, this.#options.sharedAppId, app, guild)) {
      let response: Response;
      try {
        response = await (this.#options.fetch ?? fetch)(new URL("/internal/presence", node.url), {
          method: "POST", headers: { "content-type": "application/json", [INTERNAL_SECRET_HEADER]: this.#options.internalSecret },
          body: JSON.stringify(request), signal: AbortSignal.timeout(10_000),
        });
      } catch (error) {
        console.error(JSON.stringify({ type: "presence_forward_failed", node: node.node, error: (error as Error).message }));
        continue;
      }
      if (!response.ok) {
        console.error(JSON.stringify({ type: "presence_forward_failed", node: node.node, status: response.status }));
        continue;
      }
      const answered = await response.json() as PresenceAnswer;
      if (!("notHere" in answered)) return answer(answered);
    }
    throw new HostError("camel's connection to Discord for that server is reconnecting; try again in a minute");
  }

  /** A request for this node (/internal/presence, or its own): `notHere` when it doesn't hold that connection live. */
  async handle(request: PresenceRequest): Promise<PresenceAnswer> {
    if (!isSnowflake(request?.app) || !isSnowflake(request.guild) || !isSnowflake(request.user)) return { ok: false, error: "a presence read takes an app, a server and a user" };
    const local = this.#options.local(request.app, request.guild, request.user);
    if (!local) return { notHere: true };
    try {
      return { ok: true, presence: await local };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: error.message };
      throw error;
    }
  }
}

function answer(answered: Exclude<PresenceAnswer, { notHere: true }>): MemberPresence {
  if (!answered.ok) throw new HostError(answered.error);
  return answered.presence;
}
