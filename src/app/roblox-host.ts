import { HostError } from "../discord/index.ts";
import { LINK_PATH } from "../api/roblox-link.ts";
import type { BotManifest, RobloxHost, Snowflake } from "../types.ts";
import type { Roblox, RankChange } from "./roblox.ts";
import { serverIdOf, type Erlc } from "./erlc.ts";
import type { RobloxLink, RobloxLinks } from "./roblox-links.ts";

/**
 * One event's ctx.roblox (docs/guides.md "Roblox"): the node's Roblox client (src/app/roblox.ts) for public reads, the
 * links people made on camel's page (src/app/roblox-links.ts), and rank changes.
 *
 * - `linked(user)` answers for the event's person, or a member of one of the bot's servers (asked of Discord): a link
 *   is shown to the bots of servers its person is in, as the link page says, never to any bot that knows an id.
 * - `setRank` needs the manifest's `robloxRanks` (shown on the publish card) and the group owner's Open Cloud key in
 *   the bot's secrets (ROBLOX_API_KEY, or the name passed as `secret`), opened here and never in the sandbox. Each
 *   change is a ledgered action for one of the bot's servers (DiscordBotHost.actOutside): rate-limited, in the bot's
 *   logs, and counted by the moderation breaker (kind `ranks`).
 * - `erlc(secret)` reads an ER:LC private server through PRC's API (src/app/erlc.ts), its key in the bot's secret
 *   (the manifest's `erlc.secret`, else ERLC_SERVER_KEY). `erlcCommand` runs a command there: the manifest's
 *   `erlcCommands`, a ledgered action, and bans, kicks and unbans count toward the breaker's `erlc` kind.
 * - A preview reads Roblox and ER:LC for real; everyone in it is linked to a sample account (Roblox's own, id 1), and a
 *   rank change or ER:LC command is described in its logs, never made.
 */

export const DEFAULT_KEY_SECRET = "ROBLOX_API_KEY";
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
export const DEFAULT_ERLC_SECRET = "ERLC_SERVER_KEY";
export const ROBLOX_OPEN_CLOUD_HOST = "apis.roblox.com";
export const ERLC_API_HOST = "api.erlc.gg";
export const ERLC_COMMANDS_NEEDED = "ctx.roblox.erlc().command needs `erlcCommands: true` in the bot's manifest (publish it again after adding it)";
/** ER:LC commands that remove people or let them back: the breaker counts them. */
const ERLC_BANS = /^:(ban|pban|tban|kick|unban)\b/i;
export const ROBLOXRANKS_NEEDED = "ctx.roblox.setRank needs `robloxRanks: true` in the bot's manifest (publish it again after adding it)";
/** Everyone's link in a preview. */
export const PREVIEW_LINK: RobloxLink = Object.freeze({ id: 1, name: "Roblox", displayName: "Roblox", via: "oauth", linkedAt: "2026-01-01T00:00:00.000Z" });

export interface RobloxHostOptions {
  roblox: Roblox;
  links: RobloxLinks;
  publicUrl: string;
  manifest: Pick<BotManifest, "robloxRanks" | "erlc" | "erlcCommands">;
  /** PRC's API (ctx.roblox.erlc); absent where it isn't set up. */
  erlc?: Erlc;
  /** Whether a Discord user is the event's person or shares one of the bot's servers (DiscordBotHost.sharesServer). */
  sharesServer(user: Snowflake): Promise<boolean>;
  /** A secret's value for target `host`, or undefined when the bot has none by that name; absent where bots have no secrets. */
  secret?: (name: string, host: string) => Promise<string | undefined>;
  /** DiscordBotHost.actOutside: the ledger, its rate and the breaker. */
  act(call: string, action: string, guild: Snowflake | null, target: string, reason: string | undefined, said: string, act: () => Promise<unknown>): Promise<void>;
  /** A preview: the sample link, and rank changes logged, not made. */
  preview?: { log(message: string): void };
}

const reasonOf = (options: { reason?: unknown }) => {
  if (options.reason === undefined) return undefined;
  if (typeof options.reason !== "string" || options.reason.length > 400) throw new HostError("reason is text of at most 400 characters");
  return options.reason;
};

export function robloxHost(options: RobloxHostOptions): RobloxHost {
  const { roblox } = options;
  /** The ER:LC client and a server's key, from the bot's secret `secret` (the manifest's, else ERLC_SERVER_KEY). */
  const erlcKey = async (secret: string | null) => {
    if (!options.erlc) throw new HostError("ctx.roblox.erlc isn't set up on this server");
    const name = secret ?? options.manifest.erlc?.secret ?? DEFAULT_ERLC_SECRET;
    if (typeof name !== "string" || !SECRET_NAME.test(name)) throw new HostError("ctx.roblox.erlc takes the name of one of the bot's secrets, like ERLC_SERVER_KEY");
    if (!options.secret) throw new HostError("ctx.roblox.erlc needs the bot's secrets (its server key), which this server doesn't have yet");
    const key = await options.secret(name, ERLC_API_HOST);
    if (!key) throw new HostError(`ctx.roblox.erlc needs the private server's key in the bot's secret ${name}: its owner copies it from the server's settings in ER:LC (ER:LC API, API Key) and adds it on the bot's page`);
    return { erlc: options.erlc, name, key };
  };
  return {
    user: idOrName => roblox.user(idOrName),
    users: ids => roblox.users(ids),
    avatar: (user, given) => roblox.avatar(user, given),
    groups: user => roblox.groups(user),
    group: group => roblox.group(group),
    game: (game, given) => roblox.game(game, given),
    linkUrl: async () => new URL(LINK_PATH, options.publicUrl).toString(),
    async linked(user) {
      if (typeof user !== "string" || !/^\d{15,21}$/.test(user)) throw new HostError("ctx.roblox.linked takes a Discord user (an id, or event.user)");
      if (options.preview) return PREVIEW_LINK;
      if (!(await options.sharesServer(user))) throw new HostError("ctx.roblox.linked reads only the event's person or members of the bot's servers (of its own server, for a page call made with a server admin's or member's rights)");
      return options.links.get(user);
    },
    async setRank(group, user, role, given) {
      if (options.manifest.robloxRanks !== true) throw new HostError(ROBLOXRANKS_NEEDED);
      const secret = given.secret ?? DEFAULT_KEY_SECRET;
      if (typeof secret !== "string" || !SECRET_NAME.test(secret)) throw new HostError("secret is the name of one of the bot's secrets, like ROBLOX_API_KEY");
      const reason = reasonOf(given);
      if (!options.secret) throw new HostError("ctx.roblox.setRank needs the bot's secrets (its Open Cloud key), which this server doesn't have yet");
      const key = await options.secret(secret, ROBLOX_OPEN_CLOUD_HOST);
      if (!key) {
        throw new HostError(`ctx.roblox.setRank needs the group's Open Cloud API key in the bot's secret ${secret}: its owner makes one at create.roblox.com (Open Cloud, API keys: the group, with group:write) and adds it on the bot's page`);
      }
      if (options.preview) {
        const to = await roblox.role(Number(group), role);
        options.preview.log(`would set Roblox user ${user}'s rank in group ${group} to ${to.name} (${to.rank}); a preview never changes ranks`);
        return { group: Number(group), user: Number(user), from: { id: 0, name: "", rank: -1 }, to, changed: true };
      }
      let change: RankChange | undefined;
      await options.act("ctx.roblox.setRank", "robloxRank", given.guild ?? null, `${group}:${user}`, reason, `set Roblox user ${user}'s rank in group ${group}`, async () => {
        change = await roblox.setRank(key, secret, group, user, role);
      });
      // Done in an earlier run of this event (its retry): what it was asked for.
      return change ?? { group: Number(group), user: Number(user), from: { id: 0, name: "", rank: -1 }, to: await roblox.role(Number(group), role), changed: false };
    },
    async erlc(secret) {
      const { erlc, name, key } = await erlcKey(secret);
      return erlc.snapshot(key, name);
    },
    async erlcCommand(secret, command, given) {
      if (options.manifest.erlcCommands !== true) throw new HostError(ERLC_COMMANDS_NEEDED);
      if (typeof command !== "string" || !command.trim().startsWith(":") || command.length > 500) throw new HostError("an ER:LC command is text starting with \":\" (\":h Hello\"), 500 characters at most");
      const reason = reasonOf(given);
      const { erlc, name, key } = await erlcKey(secret);
      if (options.preview) {
        options.preview.log(`would run ${JSON.stringify(command.trim())} in the ER:LC server; a preview never runs commands`);
        return { message: "Success (a preview: not run)" };
      }
      let answer = { message: "" };
      await options.act("ctx.roblox.erlc().command", ERLC_BANS.test(command.trim()) ? "erlcBan" : "erlcCommand", given.guild ?? null, `${serverIdOf(key)}:${command.trim().slice(0, 100)}`,
        reason, `ran ${JSON.stringify(command.trim().slice(0, 100))} in ER:LC server ${serverIdOf(key)}`, async () => { answer = await erlc.command(key, name, command); });
      return answer.message ? answer : { message: "Success" };
    },
  };
}
