/**
 * `/camel add bot:<one of yours>` and `/camel remove bot:<one here>`: a server admin puts one of their camel bots in the
 * channel they are in, or takes one out, without leaving Discord. Anyone with Manage Server or Manage Channels there
 * may (or Administrator, which has both); `add` offers the invoker's bots and public bots already in this server,
 * while `remove` offers every camel bot in the channel, since it is the admin's
 * channel. The web asks for more, Manage Server or Administrator (src/api/api.ts), since it adds to any of a server's
 * channels and Discord tells it only the server-wide permissions; here Discord sends this channel's. `add` with
 * `all_channels` (every channel of the server, made later too: ALL_CHANNELS) asks for as much as the web, Manage Server
 * or Administrator; so does `remove` of a bot that hears every channel, which takes it out of the server (it can't
 * leave one channel alone).
 */

import { tierLimitMessage } from "../../app/tier-gates.ts";
import type { Snowflake } from "../../types.ts";
import { ComponentType, OptionType, Permissions } from "../api.ts";
import { ALL_CHANNELS } from "../directory.ts";
import { permissionNames } from "../install.ts";
import type { CamelInvocation, CamelReply, CamelSubcommand } from "./index.ts";

/** What `/camel add` and `/camel remove` need from camel bots. Errors carry a `code` and a message for people. */
type AddableBot = { id: string; name: string; app: { id: Snowflake; name: string } | null; public?: true; grant?: string | null; permissions?: bigint };
export interface ChannelBots {
  alreadyHere?(guild: Snowflake, user: Snowflake): Promise<AddableBot[]>;
  addPublic?(user: Snowflake, bot: string, guild: Snowflake, channel: Snowflake | typeof ALL_CHANNELS): Promise<void>;
  /** The user's bots (by Discord user id), newest first. */
  owned(user: Snowflake): Promise<Array<{ id: string; name: string; app: { id: Snowflake; name: string } | null }>>;
  /**
   * Add the user's bot to the channel (or every channel, ALL_CHANNELS) as "Add to Discord" does (releasing it first
   * when it needs it). `hello`: the bot's hello offered at its first go-live (src/api/first-users.ts), a card the
   * answer ends with.
   */
  add(user: Snowflake, bot: string, guild: Snowflake, channel: Snowflake | typeof ALL_CHANNELS): Promise<{ hello?: { content: string; components: unknown[] } } | void>;
  /**
   * The camel bots in a channel, with the name of each one's own Discord app (null on the shared one), and those that
   * hear every channel of its server (`all`).
   */
  inChannel(guild: Snowflake, channel: Snowflake): Promise<Array<{ id: string; name: string; app: string | null; all?: true }>>;
  /**
   * Take the bot out of that channel only (or of every channel, ALL_CHANNELS). Returns the server's channels it is
   * still in: with none, it is out of the server (on the shared app, its commands there go), but the app it runs on
   * stays a member there. `by`: who ran /camel remove (the change log's, src/api/bot-changes.ts).
   */
  remove(bot: string, guild: Snowflake, channel: Snowflake | typeof ALL_CHANNELS, by?: Snowflake): Promise<Snowflake[]>;
  /** The link that adds a Discord app (a bot's own, or the shared one) to the server, or grants it `permissions` there. */
  appInstallUrl(app: Snowflake, guild: Snowflake, permissions?: bigint): string;
  /** The permissions a bot asks its servers for (its manifest's: botPermissions). */
  /** What the bot asks its servers for, on the app it runs on (or `on` that kind of app). */
  permissions(bot: string, on?: "shared" | "own"): Promise<bigint>;
  /**
   * What the shared app's role in a server should allow: every camel bot's there on it, and `bot`'s
   * (sharedAppPermissions). A grant link asks for all of it: Discord sets the role to exactly what is ticked.
   */
  serverPermissions(guild: Snowflake, bot: string): Promise<bigint>;
  /** The shared camel app: `/camel` installed to a user runs in servers it isn't in. */
  sharedAppId: Snowflake;
  /** Where people make bots. */
  publicUrl: string;
}

export const MANAGES = Permissions.ADMINISTRATOR | Permissions.MANAGE_GUILD | Permissions.MANAGE_CHANNELS;
export const NOT_IN_SERVER = "Use this in a server's channel.";
export const NOT_A_MANAGER = "You need Manage Server or Manage Channels here to add or remove bots.";
/** Every channel of a server: Manage Server (or Administrator), as the web asks. */
const MANAGES_SERVER = Permissions.ADMINISTRATOR | Permissions.MANAGE_GUILD;
export const NOT_A_SERVER_MANAGER = "You need Manage Server to add a bot to every channel.";

/** The server, channel and permission check both subcommands start with; a reply when one is missing. */
function where(invocation: CamelInvocation): { guild: Snowflake; channel: Snowflake } | string {
  if (!invocation.guild || !invocation.channel) return NOT_IN_SERVER;
  if (invocation.permissions === null || (invocation.permissions & MANAGES) === 0n) return NOT_A_MANAGER;
  return { guild: invocation.guild, channel: invocation.channel };
}

const errorOf = (error: unknown) => ({
  code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : null,
  message: error instanceof Error ? error.message : String(error),
  status: typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : null,
});

const match = (query: string, name: string) => !query || name.toLowerCase().includes(query.toLowerCase());
const botOption = (description: string) => ({ type: OptionType.STRING, name: "bot", description, required: true, autocomplete: true, max_length: 100 });

export function addCommand(bots: ChannelBots): CamelSubcommand {
  const choices = async (user: string, guild: string | null | undefined): Promise<AddableBot[]> => {
    const owned = await bots.owned(user);
    const here = guild && bots.alreadyHere ? await bots.alreadyHere(guild, user) : [];
    return [...owned.map(bot => here.find(other => other.id === bot.id) ?? bot), ...here.filter(bot => !owned.some(own => own.id === bot.id))];
  };
  /** The add itself, and what it says; `took` gets what the add returned (its hello's card, if any). */
  async function add(invocation: CamelInvocation, place: { guild: Snowflake; channel: Snowflake }, took: (result: { hello?: { content: string; components: unknown[] } } | void) => void): Promise<CamelReply> {
    const owned = await choices(invocation.user.id, invocation.guild);
    if (!owned.length) return `You have no camel bots yet. Make one at ${bots.publicUrl}, then run this again.`;
    const wanted = String(invocation.options.bot ?? "");
    // The value autocomplete chose, or a name typed without choosing.
    const bot = owned.find(entry => entry.id === wanted) ?? owned.find(entry => entry.name === wanted.toLowerCase());
    if (!bot) return `You have no bot called ${wanted}. Pick one from the list.`;
    const all = invocation.options.all_channels === true;
    if (all && (invocation.permissions! & MANAGES_SERVER) === 0n) return NOT_A_SERVER_MANAGER;
    try {
      if (bot.public) {
        if (!bots.addPublic) throw new Error("Public channel binding is unavailable");
        await bots.addPublic(invocation.user.id, bot.id, place.guild, all ? ALL_CHANNELS : place.channel);
      } else took(await bots.add(invocation.user.id, bot.id, place.guild, all ? ALL_CHANNELS : place.channel));
    } catch (error) {
      const { code, message, status } = errorOf(error);
      if (code === "app_not_installed" && bot.app) {
        return {
          content: `${bot.name} runs as its own Discord app, ${bot.app.name}, which isn't in this server yet. Add it, then run \`/camel add\` again.`,
          components: [{ type: ComponentType.ACTION_ROW, components: [{ type: ComponentType.BUTTON, style: 5, label: `Add ${bot.app.name}`.slice(0, 80), url: bots.appInstallUrl(bot.app.id, place.guild, await bots.permissions(bot.id, "own")) }] }],
        };
      }
      if (code === "app_not_installed") {
        return {
          content: `camel bots isn't in this server yet. Add it, then run \`/camel add\` again.`,
          components: [{ type: ComponentType.ACTION_ROW, components: [{ type: ComponentType.BUTTON, style: 5, label: "Add camel bots", url: bots.appInstallUrl(bots.sharedAppId, place.guild, await bots.permissions(bot.id)) }] }],
        };
      }
      if (code === "invalid_request") return `${bot.name} can't live here: bots go in text and announcement channels it can see.`;
      if (code === "draft_invalid") return `${bot.name} isn't ready to go live yet. ${message}`;
      // Our own refusals are for people; anything else is logged by the caller.
      if (status !== null && status < 500) return tierLimitMessage(error, bots.publicUrl);
      throw error;
    }
    const added = all
      ? `${bot.name} hears every channel in this server now, new ones too: it reads every message it can see, and its AI uses its owner’s shared free AI, then their credits. ` +
        `Private channels it can't view stay private. Type / here to use its commands.`
      : `${bot.name} is in <#${place.channel}> now. Type / here to use its commands.`;
    // A bot that makes channels and threads, moderates or manages roles (its manifest's `channels`, `moderation` and
    // `roles`) needs more of the shared app than it may have here: someone who manages the server grants it on
    // Discord's screen (the app's role gets them). What's missing is this bot's; the link asks for every camel bot's
    // there, so granting it takes nothing away from the others.
    if (bot.app || (!bot.public && invocation.appPermissions === null)) return added;
    const needed = await bots.permissions(bot.id);
    const granted = bot.public ? (bot.permissions ?? 0n) & (invocation.appPermissions ?? 0n) : invocation.appPermissions!;
    if ((granted & needed) === needed || (!bot.public && (granted & Permissions.ADMINISTRATOR) !== 0n)) return added;
    return {
      content: `${added} It also needs permissions camel bots doesn't have here yet (${permissionNames(needed & ~granted).join(", ")}): someone who manages the server can grant them.`,
      components: [{ type: ComponentType.ACTION_ROW, components: [{ type: ComponentType.BUTTON, style: 5, label: "Grant permissions", url: bot.public && bot.grant ? bot.grant : bots.appInstallUrl(bots.sharedAppId, place.guild, needed | await bots.serverPermissions(place.guild, bot.id)) }] }],
    };
  }

  return {
    def: {
      type: OptionType.SUB_COMMAND, name: "add", description: "Add one of your camel bots to this channel",
      options: [
        botOption("Which of your bots"),
        { type: OptionType.BOOLEAN, name: "all_channels", description: "Every channel of this server, new ones too: it reads every message it can see" },
      ],
    },
    async autocomplete(invocation, focused) {
      if (focused.name !== "bot") return [];
      const owned = await choices(invocation.user.id, invocation.guild);
      return owned.filter(bot => match(focused.value, bot.name)).map(bot => ({ name: bot.public ? `${bot.name} (already here)` : bot.app ? `${bot.name} (as ${bot.app.name})` : bot.name, value: bot.id }));
    },
    async run(invocation): Promise<CamelReply> {
      const place = where(invocation);
      if (typeof place === "string") return place;
      let hello: { content: string; components: unknown[] } | undefined;
      const reply = await add(invocation, place, result => (hello = result?.hello));
      if (!hello) return reply;
      // Its hello's card after what was said (all of it private, in this channel).
      const said = typeof reply === "string" ? { content: reply, components: [] } : { content: reply.content, components: reply.components ?? [] };
      return { content: `${said.content}\n\n${hello.content}`.slice(0, 2_000), components: [...said.components, ...hello.components] };
    },
  };
}

export function removeCommand(bots: ChannelBots): CamelSubcommand {
  return {
    def: { type: OptionType.SUB_COMMAND, name: "remove", description: "Remove a camel bot from this channel only", options: [botOption("Which bot")] },
    async autocomplete(invocation, focused) {
      if (focused.name !== "bot" || !invocation.guild || !invocation.channel) return [];
      return (await bots.inChannel(invocation.guild, invocation.channel)).filter(bot => match(focused.value, bot.name)).map(bot => ({ name: bot.name, value: bot.id }));
    },
    async run(invocation): Promise<CamelReply> {
      const place = where(invocation);
      if (typeof place === "string") return place;
      const here = await bots.inChannel(place.guild, place.channel);
      const wanted = String(invocation.options.bot ?? "");
      const bot = here.find(entry => entry.id === wanted) ?? here.find(entry => entry.name === wanted.toLowerCase());
      if (!bot) return here.length ? `There's no camel bot called ${wanted} in this channel.` : "There are no camel bots in this channel.";
      // It hears every channel: someone who manages the server chose that, and only they take it out (of the server).
      if (bot.all) {
        if ((invocation.permissions! & MANAGES_SERVER) === 0n) {
          return `${bot.name} hears every channel in this server, so it can't leave this one alone. Someone with Manage Server can take it out of the server with \`/camel remove\`; or keep it out of this channel by denying its app View Channel in the channel's permissions.`;
        }
        await bots.remove(bot.id, place.guild, ALL_CHANNELS, invocation.user.id);
        return `${bot.name} heard every channel in this server; it's out of the server now. ${bot.app ? `Its own Discord app, ${bot.app},` : "camelBot"} stays in the server.`;
      }
      const still = await bots.remove(bot.id, place.guild, place.channel, invocation.user.id);
      if (still.length) return `${bot.name} left <#${place.channel}>. It's still in its other channels in this server.`;
      // Its last channel here: the member it shows as stays (camelBot, which every camel bot on the shared app is, or
      // its own app), since nothing here takes an app out of a server.
      const member = bot.app ? `Its own Discord app, ${bot.app},` : "camelBot";
      return `${bot.name} left <#${place.channel}>, its last channel in this server. ${member} stays in the server.`;
    },
  };
}
