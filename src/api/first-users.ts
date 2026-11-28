import { finalDmRefusal } from "../discord/rest.ts";
import { createHash } from "node:crypto";
import { botAccess, workedBy } from "./sharing.ts";
import type { Db } from "../db.ts";
import type { BotManifest, Snowflake } from "../types.ts";
import { BUILDER, ButtonStyle, ComponentType, MessageFlags, ResponseType, THREAD_TYPES, containsToken, escapeMarkdown, openDm, type DiscordRest, type RawInteraction, type RawUser } from "../discord/index.ts";
import type { PostResult } from "../discord/post-as.ts";
import { opsEvent } from "../ops/events.ts";
import { ApiError, badRequest, notFound } from "./http.ts";
import { HELLO_ASK } from "../shared/hello.ts";

/**
 * First real users (docs/operations/owner-notices.md, "First real users"; migrations/118_first_users.sql). Owners whose
 * bot gets used by people other than themselves come back far more often, so each new bot is helped to its first users.
 *
 * - Its go-live: a bot's first channel (Bots.bind) is a bot_go_lives row. An owner's first go-live puts them in the A/B
 *   test (first_users_owners): half of them, by a salted hash of their id (`firstUsersArm`), are the test arm.
 * - Its hello, at a test-arm bot's first go-live, once: the bot offers to say hi in the channel it was added to, in its
 *   own name and picture, with words made from its commands (`helloText`). Where camel-builder's add card was the path,
 *   its turn resumes, so camel-builder offers it (post_hello's card: Post it, Copy it, Not now; a reply changes the words
 *   or the channel). Otherwise one place shows it: the web's "added to Discord" screen (an add on the web), else
 *   `/camel add`'s private answer, else a DM card from camelBot (one a day per owner); camel-builder changes it when
 *   asked. Whatever happens is kept, with when: offered (shown), posted, copied, dismissed.
 * - The post (`post`) goes as the bot would post there (src/discord/post-as.ts): only in a channel the bot is added to,
 *   mentioning no one, checked first that its app may send there, claimed first so one node posts it, and recorded as
 *   the bot's, so replies reach it.
 */

export const FIRST_USERS = Object.freeze({
  /** After its go-live, how long the web's success screen offers a bot's hello. */
  offerMinutes: 60,
  /** A hello's length at most (Discord's 2,000, with room). */
  helloChars: 1_500,
  /** Commands a hello lists. */
  commands: 3,
});

export type Arm = "test" | "control";

/** An owner's arm: half test, half control, by their id's hash (salted: no other split by id lines up with it). */
export const firstUsersArm = (user: string): Arm => createHash("sha256").update(`first-users-v1:${user}`).digest()[0] < 128 ? "test" : "control";

/** A bot as its hello names it: its name (its command on Camel's app), its look's name there, its own app's name. */
export interface HelloBot { name: string; displayName?: string | null; appName?: string | null }

/** A command as people type it: `/pip roll` on Camel's app, `/roll` on the bot's own app (with its group, if any). */
export const commandText = (bot: HelloBot, command: { name: string; group?: string | undefined }) =>
  `/${[bot.appName ? null : bot.name, command.group, command.name].filter(Boolean).join(" ")}`;

/**
 * A bot's hello, in its own voice, from what it really does: its released manifest's commands (those anyone may use,
 * with their descriptions) and whether it reads messages. Always the same for the same bot and version.
 */
export function helloText(bot: HelloBot, manifest: Pick<BotManifest, "commands"> | null | undefined, handlers: readonly string[] | null | undefined): string {
  const name = bot.appName ?? (bot.displayName?.trim() || bot.name);
  const usable = (manifest?.commands ?? []).filter(command => !command.requires?.length);
  const shown = usable.slice(0, FIRST_USERS.commands);
  const talk = handlers?.includes("message")
    ? bot.appName ? { first: "Mention me to talk to me", also: "Or mention me", like: `@${bot.appName} hi` } : { first: "Start a message with my name to talk to me", also: "Or start a message with my name", like: `${bot.name}, hi` }
    : null;
  if (!shown.length) return talk ? `Hi, I'm ${name}. ${talk.first}, like “${talk.like}”.` : `Hi, I'm ${name}, the new bot here.`;
  const describe = (text: string) => text.trim().replace(/[.\s]+$/, "");
  return [
    `Hi, I'm ${name}. Here's what I can do:`,
    ...shown.map(command => `- ${commandText(bot, command)}${describe(command.description) ? ` · ${describe(command.description)}` : ""}`),
    ...(usable.length > shown.length ? [bot.appName ? `Type / and pick ${bot.appName} to see the rest.` : `Type /${bot.name} to see the rest.`] : []),
    ...(talk ? [`${talk.also}, like “${talk.like}”.`] : []),
  ].join("\n");
}

/** A hello as it would be posted: its words, and where. */
export interface HelloDraft {
  bot: { id: string; name: string };
  /** Its own app's name (its role's); null on Camel's app, whose role is camelBot. */
  appName: string | null;
  text: string;
  guild: { id: Snowflake; name: string };
  channel: { id: Snowflake; name: string };
}

/**
 * The offer's words before the hello, by where it is shown: camel-builder's card says a reply changes it (a reply goes
 * to camel-builder there); camelBot's card (a DM, or `/camel add`'s private answer) says to ask camel-builder, with a
 * button that opens the chat (a DM reply to it goes to camel-builder too, told which card: `cardNote`). The web's
 * success screen says it in its own layout.
 */
export function offerText(draft: HelloDraft, where: "builder" | "dm"): string {
  // camelBot's card is Discord markdown: a server named "[Claim Nitro](https://…)" stays words, never a masked link.
  const name = where === "dm" ? escapeMarkdown(draft.bot.name) : draft.bot.name;
  const guild = where === "dm" ? escapeMarkdown(draft.guild.name) : draft.guild.name;
  const channel = where === "dm" ? `<#${draft.channel.id}>` : `#${draft.channel.name}`;
  const change = where === "dm" ? "Ask camel-builder to change the words or the channel." : "Reply to change the words or the channel.";
  return `${name} is live in ${guild}. Want ${name} to say hi so your group knows it's there? It would post this in ${channel}. ${change}`;
}

/** Why a hello can't go where it would: what the bot's role lacks there, and who can allow it. */
export function refusalText(draft: HelloDraft, missing: string[]): string {
  const role = draft.appName ?? "camelBot";
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0] ?? "Send Messages";
  return `${draft.bot.name} can't post in #${draft.channel.name}. Its role, ${role}, needs ${list} there. Someone who manages ${draft.guild.name} can allow ${missing.length > 1 ? "them" : "it"} in the channel's settings, under Permissions.`;
}

/** Why a hello can't go where it would at all (src/discord/post-as.ts `cannot`). */
export function cannotText(draft: HelloDraft, cannot: "not_added" | "not_text" | "not_in_server"): string {
  const name = draft.bot.name;
  if (cannot === "not_added") return `${name} isn't added to #${draft.channel.name}, so its hello can't go there. Add it there first, or pick one of its channels.`;
  if (cannot === "not_text") return `#${draft.channel.name} is a forum or a category, so ${name} can't post there. Pick a text channel.`;
  return `${draft.appName ?? "camelBot"} isn't in ${draft.guild.name} anymore, so ${name} can't post there.`;
}

/**
 * Where a hello goes in a server where the bot hears every channel: #general, else the server's system channel (where
 * Discord says who joined), else a channel named like general, else the first it can view.
 */
export function helloChannelOf<T extends { id: string; name: string }>(channels: readonly T[], system: string | null): T | null {
  return channels.find(channel => channel.name.toLowerCase() === "general") ?? (system ? channels.find(channel => channel.id === system) : undefined)
    ?? channels.find(channel => /general/i.test(channel.name)) ?? channels[0] ?? null;
}

/** The chat with camel-builder about a bot, with `ask` in the message box after its @name (web/src/router.tsx `ask`). */
export const askUrl = (publicUrl: string, bot: string, ask: string) => {
  const url = new URL(`/bots/${encodeURIComponent(bot)}`, publicUrl);
  url.searchParams.set("ask", ask);
  return url.toString();
};

/** A tip's email's Stop these (src/ops/first-user-notices.ts): a page that turns the owner's tips off, signed. */
export const TIPS_STOP_PATH = "/auth/tips/stop";
/** Its link for `user`, signed with `seal` (Auth.seal). */
export const tipsStopUrl = (publicUrl: string, user: string, seal: (value: string) => string) => {
  const url = new URL(TIPS_STOP_PATH, publicUrl);
  url.searchParams.set("t", seal(`tips:${user}`));
  return url.toString();
};
/** The user a Stop these token is for, checked with `unseal` (Auth.unseal); null when it isn't one. */
export const tipsUserOf = (token: string, unseal: (value: string) => string | null) => {
  const value = token ? unseal(token) : null;
  return value?.startsWith("tips:") ? value.slice(5) : null;
};

export type HelloAction = "shown" | "copied" | "dismissed";
const HELLO_EVENTS = { shown: "hello_shown", copied: "hello_copied", dismissed: "hello_dismissed" } as const;
/** Posted (its link); refused (nothing sent, saying why); or no offer open to post (`closed`: the API's and cards' Post it). */
export type HelloPosted = { posted: { channel: { id: Snowflake; name: string }; message: Snowflake; url: string } } | { refused: string } | { closed: string };

/** A card with buttons, as a message's content and components. */
export interface HelloCard { content: string; components: Array<Record<string, unknown>> }

export const HELLO_LIMITS = Object.freeze({
  /** How long a post's claim holds before another node may take it over (its node stopped while posting). */
  claimSeconds: 120,
  /** How long a second Post it waits for the one posting to finish. */
  waitMs: 10_000,
  /** One hello DM card per owner in this many hours at most. */
  dmHours: 24,
});

export interface FirstUsersOptions {
  db: Db;
  publicUrl: string;
  /** The shared app's REST client and id: DM cards, and answers to their buttons. */
  rest: DiscordRest;
  applicationId: Snowflake;
  /** Post as a bot (src/discord/post-as.ts `postAsBot`). */
  post(bot: string, channel: Snowflake, content: string, scope?: string): Promise<PostResult>;
  /** A server's text channels the bot's app can view (Bots.channels), to find one by name. */
  channels?(bot: string, guild: Snowflake): Promise<Array<{ id: Snowflake; name: string }>>;
  /** A server's system channel (Bots.systemChannel), for a hello where the bot hears every channel. */
  systemChannel?(bot: string, guild: Snowflake): Promise<Snowflake | null>;
  /** A channel or thread as the bot's app sees it (post-as.ts `channelAs`), for a thread named by id. */
  channelOf?(bot: string, channel: Snowflake): Promise<{ type: number; name?: string; guild_id?: Snowflake; parent_id?: Snowflake | null } | null>;
  /** Records the DM card as camel-builder's (BotDirectory.recordSent), so a reply to it goes there. */
  recordSent?(bot: string, channel: Snowflake, message: Snowflake): Promise<void>;
}

/** camel-builder in DMs (BuilderDm.about), for the first-user notice's Something else: set once it's made. */
export interface BuilderAsk { about(user: RawUser, channel: Snowflake, bot: string, locale?: string): Promise<void> }

/** What the owner clicked on a tip (src/ops/first-user-notices.ts), as first_user_notices.answer keeps it. */
type TipAnswer = "posted" | "dismissed" | "stopped" | "idea" | "other";

const NONE = { parse: [] as string[] };
/** Discord's thread channel types (src/discord/api.ts THREAD_TYPES). */
const THREADS = THREAD_TYPES;
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;
/** Each line of `text` as a Discord quote. */
const quoted = (text: string) => text.split("\n").map(line => `> ${line}`).join("\n");

export class FirstUsers {
  readonly options: FirstUsersOptions;
  /** camel-builder in DMs, once made (src/app/node.ts): the first-user notice's buttons ask it. */
  builder?: BuilderAsk;

  constructor(options: FirstUsersOptions) { this.options = options; }

  /**
   * A bot was added to a channel (Bots.bind): its first go-live is kept, where (`channel`: the one it was added to; for
   * every channel of a server, the one its hello would go to), and its owner's first puts them in the test. Whether
   * this was its first.
   */
  async wentLive(bot: string, owner: string, guild: Snowflake, channel: Snowflake | null | (() => Promise<Snowflake | null>)): Promise<boolean> {
    const { db } = this.options;
    if ((await db.query("select 1 from bot_go_lives where bot = $1", [bot])).rowCount) return false;
    const where = typeof channel === "function" ? await channel().catch(() => null) : channel;
    const { rowCount } = await db.query(
      "insert into bot_go_lives (bot, owner, guild, channel) values ($1, $2, $3, $4) on conflict (bot) do nothing", [bot, owner, guild, where]);
    if (!rowCount) return false;
    // In the test unless a bot of theirs was live before the release: their first go-live since enrolls them, and a
    // second at the same moment finds them enrolled (its insert waits for the other's; the arm is read after, anew).
    await db.query(`
      insert into first_users_owners (user_id, arm, bot)
      select $1, $2, $3 where not exists (select 1 from bot_go_lives where owner = $1 and prior)
      on conflict (user_id) do nothing`, [owner, firstUsersArm(owner), bot]);
    const { rows: [row] } = await db.query(
      "update bot_go_lives set arm = (select arm from first_users_owners where user_id = $1) where bot = $2 returning arm", [owner, bot]);
    void opsEvent(db, "bot_went_live", bot, { owner, guild, arm: row?.arm ?? null });
    return true;
  }

  /**
   * Whose a bot's go-live row (bot_go_lives) is, for someone acting on it: its owner's for anyone who works on it (a
   * shared bot's collaborator too, src/api/sharing.ts), so a collaborator's add and Post it find its hello; anyone
   * else's own, which finds nothing.
   */
  private async keyOf(person: string, bot: string): Promise<string> {
    return (await botAccess(this.options.db, person, bot))?.owner ?? person;
  }

  /**
   * Where a bot's hello is offered, after it was added, by how the add happened: `builder` when camel-builder's add card
   * was the path (its turn goes on: `tellBuilder`), else `elsewhere`, shown in one place, `show`: `web` (the web's
   * success screen, after an add there), `reply` (`/camel add`'s private answer: `offerHere`), or `dm` (a DM card from
   * camelBot now, when nothing else shows it: an install link opened signed out). Only a test-arm bot's first go-live,
   * within FIRST_USERS.offerMinutes, once: the first to claim it decides where. Whether this claimed it.
   */
  async offer(person: string, bot: string, via: "builder" | "elsewhere", show: "web" | "reply" | "dm" = "web"): Promise<boolean> {
    const { db } = this.options;
    const owner = await this.keyOf(person, bot);
    const { rowCount } = await db.query(`
      update bot_go_lives set hello_via = $3 where bot = $1 and owner = $2 and arm = 'test' and not prior and hello_via is null
        and live_at > now() - make_interval(mins => $4)`, [bot, owner, via, FIRST_USERS.offerMinutes]);
    if (!rowCount) return false;
    void opsEvent(db, "hello_offered", bot, { owner, via, ...(via === "elsewhere" ? { show } : {}) });
    if (via === "elsewhere" && show === "dm") {
      // Its card goes to whoever added it (a shared bot's collaborator, say), not only its owner.
      void this.draft(owner, bot).then(draft => this.dmCard(owner, draft, person))
        .catch(error => console.error(JSON.stringify({ type: "hello_dm_failed", bot, error: (error as Error).message })));
    }
    return true;
  }

  /**
   * `/camel add` added a bot (camel-builder isn't waiting on it): its hello offered in the command's private answer, in
   * that channel, as camelBot's card (Post it, Copy it, Not now, Ask camel-builder). The card, or null when none is
   * offered (or it can't be drafted).
   */
  async offerHere(owner: string, bot: string): Promise<HelloCard | null> {
    if (!await this.offer(owner, bot, "elsewhere", "reply")) return null;
    try {
      const card = this.card(await this.draft(owner, bot));
      await this.record(owner, bot, "shown");
      return card;
    } catch (error) {
      console.error(JSON.stringify({ type: "hello_offer_failed", bot, error: (error as Error).message }));
      return null;
    }
  }

  /**
   * camel-builder's add went through (request_install's answer, add_channel): the hello offered there, if this was the
   * bot's first go-live (claimed for camel-builder, unless the add's own route claimed it first), told once. The draft
   * camel-builder offers, or null.
   */
  async tellBuilder(owner: string, bot: string): Promise<HelloDraft | null> {
    const { db } = this.options;
    owner = await this.keyOf(owner, bot);
    await this.offer(owner, bot, "builder");
    const { rowCount } = await db.query(`
      update bot_go_lives set hello_told_at = now() where bot = $1 and owner = $2 and hello_via = 'builder' and hello_told_at is null
        and posted_at is null and copied_at is null and dismissed_at is null and live_at > now() - make_interval(mins => $3)`, [bot, owner, FIRST_USERS.offerMinutes]);
    if (!rowCount) return null;
    try { return await this.draft(owner, bot); }
    catch (error) {
      console.error(JSON.stringify({ type: "hello_offer_failed", bot, error: (error as Error).message }));
      return null;
    }
  }

  /** The hello the web's success screen offers now: the bot's, offered elsewhere, not answered, within offerMinutes. */
  async webOffer(owner: string, bot: string): Promise<HelloDraft | null> {
    owner = await this.keyOf(owner, bot);
    const { rows } = await this.options.db.query(`
      select 1 from bot_go_lives where bot = $1 and owner = $2 and hello_via = 'elsewhere' and posted_at is null and copied_at is null
        and dismissed_at is null and live_at > now() - make_interval(mins => $3)`, [bot, owner, FIRST_USERS.offerMinutes]);
    return rows.length ? this.draft(owner, bot) : null;
  }

  /**
   * A bot's hello as it would be posted: its words (`text`, else made from its commands) in a channel it is added to
   * (`channel`, an id or a name: one of its channels, a thread under one, or any channel of a server where it hears
   * every channel; else the one it first went live in while it is still added there, else its first). Never a channel
   * it isn't added to: on the shared app, other owners' bots' channels are camelBot's too. 404 for a bot not theirs,
   * 409 for one in no server, 400 for words or a channel that won't do.
   */
  async draft(owner: string, bot: string, wanted: { text?: string | undefined; channel?: string | undefined } = {}): Promise<HelloDraft> {
    const { db } = this.options;
    owner = await this.keyOf(owner, bot);
    const { rows: [row] } = await db.query(`
      select d.bot, d.name, d.app, a.name as app_name, p.display_name, l.guild as live_guild, l.channel as live_channel, v.manifest, v.handlers
      from app_bots b join discord_bots d using (bot) left join discord_apps a on a.application_id = d.app left join bot_profiles p on p.bot = b.bot
        left join bot_go_lives l on l.bot = b.bot left join bot_releases r on r.bot = b.bot left join bot_versions v on v.bot = r.bot and v.version = r.version
      where b.bot = $1 and b.owner = $2`, [bot, owner]);
    if (!row) throw notFound("No such bot");
    const { rows: bindings } = await db.query<{ guild: string; channels: string[]; all: boolean }>(
      "select guild, channels, all_channels as all from discord_bindings b where bot = $1 and not exists (select 1 from bot_public_servers p where p.bot = b.bot and p.guild = b.guild) order by created_at, guild", [bot]);
    if (!bindings.length) throw new ApiError(409, "not_in_a_server", `@${row.name} isn't in a server yet. Add it to one first.`);
    const servers = bindings.map(binding => binding.guild);
    /** Whether the bot is added to `channel` of `guild`: one of its channels there, or it hears every channel there. */
    const added = (guild: string, channel: string) => bindings.some(binding => binding.guild === guild && (binding.all || binding.channels.includes(channel)));
    const hello: HelloBot = { name: row.name, displayName: row.app ? null : row.display_name, appName: row.app ? row.app_name : null };
    let text = helloText(hello, row.manifest, row.handlers);
    if (wanted.text !== undefined && wanted.text.trim()) {
      text = wanted.text.trim();
      if (text.length > FIRST_USERS.helloChars) throw badRequest(`A hello fits ${FIRST_USERS.helloChars.toLocaleString("en-US")} characters. This one has ${text.length}.`, "hello_too_long");
      if (containsToken(text)) throw badRequest("A hello can't contain a token.", "token_in_text");
    }
    const named = async (guild: string, channel: string) =>
      (await db.query("select name from bot_channels where channel = $1 and guild = $2", [channel, guild])).rows[0]?.name as string | undefined;
    const listing = new Map<string, Promise<Array<{ id: string; name: string }>>>();
    const listed = (guild: string) => {
      if (!listing.has(guild)) listing.set(guild, this.options.channels ? this.options.channels(bot, guild).catch(() => []) : Promise.resolve([]));
      return listing.get(guild)!;
    };
    const nameOf = async (guild: string, channel: string) => (await named(guild, channel)) ?? (await listed(guild)).find(entry => entry.id === channel)?.name ?? "its channel";
    // Its servers, the one it went live in first.
    const guilds = [...servers].sort((a, b) => Number(b === row.live_guild) - Number(a === row.live_guild));
    let place: { guild: string; channel: { id: string; name: string } } | null = null;
    if (wanted.channel?.trim()) {
      const want = wanted.channel.trim().replace(/^<#(\d+)>$/, "$1").replace(/^#/, "");
      const byId = /^\d{15,21}$/.test(want);
      for (const guild of guilds) {
        if (byId && bindings.some(binding => binding.guild === guild && binding.channels.includes(want))) {
          place = { guild, channel: { id: want, name: await nameOf(guild, want) } };
          break;
        }
        // By name: one of its channels there (its names kept when it was added), or any where it hears every channel.
        const { rows: known } = byId ? { rows: [] } : await db.query<{ channel: string; name: string }>(
          "select channel, name from bot_channels where guild = $1 and lower(name) = lower($2)", [guild, want]);
        const found = known.find(entry => added(guild, entry.channel)) ?? (await listed(guild)).find(entry => (byId ? entry.id === want : entry.name.toLowerCase() === want.toLowerCase()) && added(guild, entry.id));
        if (found) { place = { guild, channel: "channel" in found ? { id: found.channel, name: found.name } : { id: found.id, name: found.name } }; break; }
      }
      // A thread under one of its channels (or in a server where it hears every channel), by id.
      if (!place && byId && this.options.channelOf) {
        const thread = await this.options.channelOf(bot, want).catch(() => null);
        if (thread?.guild_id && THREADS.has(thread.type) && (added(thread.guild_id, want) || (thread.parent_id && added(thread.guild_id, thread.parent_id)))) {
          place = { guild: thread.guild_id, channel: { id: want, name: thread.name ?? "its thread" } };
        }
      }
      if (!place) throw badRequest(`@${row.name} isn't added to ${byId ? "that channel" : `a channel called #${want}`}. Its hello can go only in a channel it's added to.`, "unknown_channel");
    } else if (row.live_guild && row.live_channel && added(row.live_guild, row.live_channel)) {
      place = { guild: row.live_guild, channel: { id: row.live_channel, name: await nameOf(row.live_guild, row.live_channel) } };
    } else {
      // Where it went live first isn't its channel now: its first channel, or where it hears every channel, the pick there.
      const first = bindings.find(binding => binding.channels.length && !binding.all) ?? bindings[0]!;
      if (!first.all && first.channels.length) place = { guild: first.guild, channel: { id: first.channels[0]!, name: await nameOf(first.guild, first.channels[0]!) } };
      else {
        const system = this.options.systemChannel ? await this.options.systemChannel(bot, first.guild).catch(() => null) : null;
        const pick = helloChannelOf(await listed(first.guild), system);
        if (!pick) throw new ApiError(409, "no_channel", `@${row.name} has no channel to post its hello in. Name one.`);
        place = { guild: first.guild, channel: { id: pick.id, name: pick.name } };
      }
    }
    const { rows: [server] } = await db.query(`
      select coalesce(nullif(ag.name, ''), g.name) as name from (select 1) one
        left join app_guilds ag on ag.app = $2 and ag.guild = $1 left join discord_guilds g on g.guild = $1`, [place.guild, row.app]);
    return {
      bot: { id: row.bot, name: row.name }, appName: row.app ? row.app_name : null, text,
      guild: { id: place.guild, name: server?.name ?? "your server" }, channel: place.channel,
    };
  }

  /**
   * Post a bot's hello as the bot, as `draft` says. Claimed first on its go-live row (`posting_at`), so one post of it
   * goes at a time on any node; a claim older than HELLO_LIMITS.claimSeconds (its node stopped) is taken over, and the
   * post's nonce (post-as.ts) makes that second send the first message. `again` (camel-builder's post_hello, asked for
   * it): a new hello even after one was posted; otherwise (an offer's Post it) one posted already is its link again.
   * Nothing sent when it can't post there, saying why. A post is kept on its go-live row (if it has one), and a DM
   * card still open says so.
   */
  async post(owner: string, draft: HelloDraft, options: { settle?: boolean; again?: boolean } = {}): Promise<HelloPosted> {
    const { db } = this.options;
    const bot = draft.bot.id;
    owner = await this.keyOf(owner, bot);
    const claim = await this.claim(owner, draft, options.again ?? true);
    if (!("claimed" in claim)) return claim;
    try {
      // Its claim makes it one post (its nonce): the same words posted again later are a new message.
      const result = await this.options.post(bot, draft.channel.id, draft.text, claim.claimed ?? undefined);
      if ("refused" in result) {
        void opsEvent(db, "hello_refused", bot, { owner, missing: result.refused });
        return { refused: refusalText(draft, result.refused) };
      }
      if ("cannot" in result) {
        void opsEvent(db, "hello_refused", bot, { owner, cannot: result.cannot });
        return { refused: cannotText(draft, result.cannot) };
      }
      const guild = result.guild ?? draft.guild.id;
      const url = `https://discord.com/channels/${guild}/${draft.channel.id}/${result.posted}`;
      await db.query(`
        update bot_go_lives set posted_at = coalesce(posted_at, now()), hello_channel = $3, hello_message = $4 where bot = $1 and owner = $2`,
        [bot, owner, draft.channel.id, result.posted]);
      void opsEvent(db, "hello_posted", bot, { owner });
      if (options.settle !== false) void this.settleDm(bot, `✅ Posted in <#${draft.channel.id}>.`);
      return { posted: { channel: draft.channel, message: result.posted, url } };
    } finally {
      // This claim's alone: one taken over since is the other's.
      if (claim.claimed) await db.query("update bot_go_lives set posting_at = null where bot = $1 and posting_at = $2::timestamptz", [bot, claim.claimed]);
    }
  }

  /**
   * A post of a bot's hello claimed (`claimed`: the claim's time, as Postgres has it; null for a bot with no go-live
   * row, which has nothing to claim), or what to answer instead: posted already (and not `again`), its link; another
   * post of it still going after HELLO_LIMITS.waitMs, refused. A claim a post let go of (refused) is taken here.
   */
  private async claim(owner: string, draft: HelloDraft, again: boolean): Promise<{ claimed: string | null } | HelloPosted> {
    const { db } = this.options;
    const bot = draft.bot.id;
    for (const deadline = Date.now() + HELLO_LIMITS.waitMs; ; await new Promise(resolve => setTimeout(resolve, 200))) {
      const { rows: [claimed] } = await db.query(`
        update bot_go_lives set posting_at = clock_timestamp() where bot = $1 and owner = $2 and ($3::boolean or hello_message is null)
          and (posting_at is null or posting_at < now() - make_interval(secs => $4)) returning posting_at::text as at`, [bot, owner, again, HELLO_LIMITS.claimSeconds]);
      if (claimed) return { claimed: claimed.at as string };
      const { rows: [row] } = await db.query("select hello_message from bot_go_lives where bot = $1 and owner = $2", [bot, owner]);
      if (!row) return { claimed: null };
      if (row.hello_message && !again) return (await this.posted(owner, bot))!;
      if (Date.now() > deadline) return { refused: `${draft.bot.name}'s hello is being posted right now. Look in #${draft.channel.name} in a moment.` };
    }
  }

  /** A bot's hello posted already, as a post's answer: its link; null when none was. */
  private async posted(owner: string, bot: string): Promise<HelloPosted | null> {
    const { rows: [done] } = await this.options.db.query(`
      select coalesce(c.guild, l.guild) as guild, l.hello_channel, l.hello_message, c.name from bot_go_lives l left join bot_channels c on c.channel = l.hello_channel
      where l.bot = $1 and l.owner = $2 and l.hello_message is not null`, [bot, owner]);
    if (!done) return null;
    return { posted: { channel: { id: done.hello_channel, name: done.name ?? "its channel" }, message: done.hello_message, url: `https://discord.com/channels/${done.guild}/${done.hello_channel}/${done.hello_message}` } };
  }

  /**
   * The offer's Post it (the web's success screen, camelBot's card): its hello as offered, posted once. Posted already
   * (a second click, another tab, another node), its link again; a click while it posts waits for that one. Only an
   * open offer: a test-arm bot's, offered, not copied or dismissed (`closed` otherwise). `tip`: the day-3 follow-up's
   * Post it, an offer of its own (src/ops/first-user-notices.ts): a test-arm bot's, whatever came of the first.
   */
  async postOffer(owner: string, bot: string, options: { settle?: boolean; tip?: boolean } = {}): Promise<HelloPosted> {
    owner = await this.keyOf(owner, bot);
    const done = await this.posted(owner, bot);
    if (done) return done;
    const { rowCount } = await this.options.db.query(`
      select 1 from bot_go_lives where bot = $1 and owner = $2 and arm = 'test' and not prior
        ${options.tip ? "" : "and hello_via is not null and copied_at is null and dismissed_at is null"}`, [bot, owner]);
    if (!rowCount) return { closed: "There's no hello to post for this bot." };
    return this.post(owner, await this.draft(owner, bot), { ...options, again: false });
  }

  /**
   * What happened to an offer, kept the first time: `shown` (offered_at; only a bot it was offered for), `copied`,
   * `dismissed`. A DM card still open says so.
   */
  async record(owner: string, bot: string, action: HelloAction, options: { settle?: boolean } = {}): Promise<void> {
    const { db } = this.options;
    owner = await this.keyOf(owner, bot);
    const column = action === "shown" ? "offered_at" : action === "copied" ? "copied_at" : "dismissed_at";
    const { rowCount } = await db.query(`
      update bot_go_lives set ${column} = now() where bot = $1 and owner = $2 and ${column} is null${action === "shown" ? " and hello_via is not null" : ""}`, [bot, owner]);
    if (!rowCount) return;
    void opsEvent(db, HELLO_EVENTS[action], bot, { owner });
    if (action !== "shown" && options.settle !== false) void this.settleDm(bot, action === "copied" ? "📋 Copied." : "-# Not now");
  }

  // --- camelBot's card: a DM, or /camel add's private answer ---

  /** The offer as camelBot's card: Post it, Copy it, Not now, and Ask camel-builder (the chat, its box filled). */
  card(draft: HelloDraft): HelloCard {
    const bot = draft.bot.id;
    return {
      content: clip(`**${clip(offerText(draft, "dm"), 400)}**\n${quoted(draft.text)}`, 2_000),
      components: [{
        type: ComponentType.ACTION_ROW,
        components: [
          { type: ComponentType.BUTTON, style: ButtonStyle.success, label: "Post it", custom_id: `fu:h:p:${bot}` },
          { type: ComponentType.BUTTON, style: ButtonStyle.secondary, label: "Copy it", custom_id: `fu:h:c:${bot}` },
          { type: ComponentType.BUTTON, style: ButtonStyle.secondary, label: "Not now", custom_id: `fu:h:n:${bot}` },
          { type: ComponentType.BUTTON, style: ButtonStyle.link, label: "Ask camel-builder", url: askUrl(this.options.publicUrl, bot, HELLO_ASK) },
        ],
      }],
    };
  }

  /**
   * The offer as a DM card from camelBot, when nothing else shows it. One a day per owner at most (claimed on their
   * first_users_owners row, so two bots live at once send one): past it, `capped` and nothing sent; the success screen
   * and camel-builder still offer it. It goes to `recipient`: whoever added the bot (a shared bot's collaborator, say).
   */
  private async dmCard(owner: string, draft: HelloDraft, recipient = owner) {
    const { db, rest } = this.options;
    const bot = draft.bot.id;
    const { rowCount } = await db.query(`
      update first_users_owners set hello_dm_at = now() where user_id = $1 and (hello_dm_at is null or hello_dm_at < now() - make_interval(hours => $2))`,
      [owner, HELLO_LIMITS.dmHours]);
    if (!rowCount) {
      await db.query("update bot_go_lives set hello_dm = 'capped' where bot = $1", [bot]);
      return;
    }
    const { content, components } = this.card(draft);
    let result: "sent" | "unreachable" | "failed" = "sent", channel: string | null = null, message: string | null = null;
    try {
      const dmSource = { kind: "notice" as const, notice: "hello", person: recipient };
      channel = await openDm(rest, recipient, dmSource);
      message = (await rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { dm: true, dmSource, body: { content, components, allowed_mentions: NONE, flags: MessageFlags.SUPPRESS_EMBEDS } })).id;
      await this.options.recordSent?.(BUILDER, channel, message).catch(() => {});
    } catch (error) {
      result = finalDmRefusal(error) ? "unreachable" : "failed";
      console.error(JSON.stringify({ type: "hello_dm_failed", bot, result, error: (error as Error).message }));
    }
    await db.query(`
      update bot_go_lives set hello_dm = $2, hello_dm_channel = $3, hello_dm_message = $4, offered_at = case when $2 = 'sent' then coalesce(offered_at, now()) else offered_at end
      where bot = $1`, [bot, result, channel, message]);
  }

  /** A DM card answered elsewhere (the web, camel-builder): it says how, and its buttons go. */
  private async settleDm(bot: string, outcome: string) {
    const { db, rest } = this.options;
    try {
      const { rows: [row] } = await db.query("select hello_dm_channel, hello_dm_message from bot_go_lives where bot = $1 and hello_dm = 'sent'", [bot]);
      if (!row?.hello_dm_message) return;
      const path = `/channels/${row.hello_dm_channel}/messages/${row.hello_dm_message}`;
      const current = await rest.get<{ content: string; components?: unknown[] }>(path, { dm: true });
      if (!current.components?.length) return;
      await rest.patch(path, { dm: true, dmSource: { kind: "notice", notice: "hello" }, body: { content: `${current.content}\n${outcome}`, components: [], allowed_mentions: NONE } });
    } catch (error) {
      console.error(JSON.stringify({ type: "hello_dm_settle_failed", bot, error: (error as Error).message }));
    }
  }

  /**
   * A note for camel-builder when the person's DM replies to a hello DM card (`message`, the card's id; the reply goes to
   * camel-builder, the card being recorded as its): which bot and where its hello would go, so "make it shorter" or
   * "in #dice instead" needs no asking. A block web/src/lib/preview-news.ts hides; null for any other message.
   */
  async cardNote(owner: string, message: Snowflake): Promise<string | null> {
    const { rows: [row] } = await this.options.db.query(
      `select l.bot from bot_go_lives l join app_bots b using (bot) where l.hello_dm_message = $1 and l.owner = b.owner and ${workedBy("b", "$2")}`, [message, owner]);
    if (!row) return null;
    let draft: HelloDraft;
    try { draft = await this.draft(owner, row.bot); }
    catch { return null; }
    return [
      "<hello-card>",
      `The person is replying to camelBot's DM card that offered to post @${draft.bot.name}'s hello in #${draft.channel.name} (${draft.guild.name}). ` +
        `If they want other words or another channel, call post_hello for @${draft.bot.name} with them; if they want it posted as it is, call post_hello with nothing changed.`,
      "</hello-card>",
    ].join("\n");
  }

  /**
   * A click on camelBot's card's button, in a DM or a server channel (`/camel add`'s private answer): acknowledged at
   * once (Discord gives 3 s), then done as the bot's owner, who must be the one clicking; the card then says how it
   * went. Problems, and in a server the words to copy, are told privately. The custom ids: the hello at go-live
   * `fu:h:<p|c|n>:<bot>` (Post it, Copy it, Not now); the day-3 follow-up `fu:f:<p|n>:<bot>` (Post it, Not now); the
   * first user besides the owner `fu:u:<i|o>:<bot>` (its idea, or something else: camel-builder, in this DM); and each
   * tip's Stop these, `fu:s:<f|u|w>:<bot>` (w: the win-back). `background`, when given, gets the click's work, which
   * goes on after the acknowledgement.
   */
  component(interaction: RawInteraction, background?: (work: Promise<unknown>) => void): Response {
    const work = this.click(interaction).catch(error => {
      console.error(JSON.stringify({ type: "hello_click_failed", error: (error as Error).message }));
      return this.followUp(interaction, "Something went wrong. Try again in a moment.", true);
    });
    // A Cloudflare Worker closes its database when the request ends: it keeps the request open until the click is done.
    if (background) background(work);
    else void work;
    return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
  }

  private followUp(interaction: RawInteraction, content: string, ephemeral: boolean) {
    const person = (interaction.member?.user ?? interaction.user)?.id;
    return this.options.rest.post(`/webhooks/${this.options.applicationId}/${interaction.token}`, {
      dm: !interaction.guild_id, dmSource: person ? { kind: "notice", notice: "hello", person } : undefined, auth: false, body: { content, allowed_mentions: NONE, ...(ephemeral ? { flags: MessageFlags.EPHEMERAL } : {}) },
    }).catch(error => console.error(JSON.stringify({ type: "hello_follow_up_failed", error: (error as Error).message })));
  }

  private settleCard(interaction: RawInteraction, outcome: string) {
    const content = `${interaction.message?.content ?? ""}\n${outcome}`.trim();
    const person = (interaction.member?.user ?? interaction.user)?.id;
    return this.options.rest.patch(`/webhooks/${this.options.applicationId}/${interaction.token}/messages/@original`, { dm: !interaction.guild_id, dmSource: person ? { kind: "notice", notice: "hello", person } : undefined, auth: false, body: { content, components: [], allowed_mentions: NONE } })
      .catch(error => console.error(JSON.stringify({ type: "hello_card_failed", error: (error as Error).message })));
  }

  private async click(interaction: RawInteraction) {
    const user = interaction.member?.user ?? interaction.user;
    const [, kind, action, bot] = (interaction.data?.custom_id ?? "").split(":");
    if (!user || !bot) return;
    if (kind === "f" || kind === "u" || kind === "s") return this.tipClick(interaction, user, kind, action ?? "", bot);
    if (kind !== "h") return;
    const { rows: [row] } = await this.options.db.query(`
      select l.posted_at, l.copied_at, l.dismissed_at, l.hello_channel from app_bots b left join bot_go_lives l using (bot) where b.bot = $1 and ${workedBy("b", "$2")}`, [bot, user.id]);
    if (!row) return void await this.followUp(interaction, "This isn't yours to answer.", true);
    if (row.posted_at || row.copied_at || row.dismissed_at) {
      return void await this.settleCard(interaction, row.posted_at ? `✅ Posted${row.hello_channel ? ` in <#${row.hello_channel}>` : ""}.` : row.copied_at ? "📋 Copied." : "-# Not now");
    }
    if (action === "n") {
      await this.record(user.id, bot, "dismissed", { settle: false });
      return void await this.settleCard(interaction, "-# Not now");
    }
    let draft: HelloDraft;
    try { draft = await this.draft(user.id, bot); }
    catch (error) {
      if (error instanceof ApiError) return void await this.followUp(interaction, error.message, true);
      throw error;
    }
    if (action === "c") {
      await this.record(user.id, bot, "copied", { settle: false });
      await this.settleCard(interaction, `📋 Copied below. Paste it in <#${draft.channel.id}>.`);
      // On its own, so it copies as it is; in a server, for them alone.
      return void await this.followUp(interaction, draft.text, !!interaction.guild_id);
    }
    if (action !== "p") return;
    const posted = await this.postOffer(user.id, bot, { settle: false });
    if ("refused" in posted) return void await this.followUp(interaction, posted.refused, true);
    if ("closed" in posted) return void await this.followUp(interaction, posted.closed, true);
    await this.settleCard(interaction, `✅ Posted in <#${posted.posted.channel.id}>.\n${posted.posted.url}`);
  }

  /**
   * A tip's button (src/ops/first-user-notices.ts): the day-3 follow-up's Post it (its hello, as offered at go-live) and
   * Not now, the first user's Something else (camel-builder in this DM, the person's DMs going to it; its idea's button
   * is a link), and Stop these ("Tips for getting my bots used" off). Each answers the tip once, claimed first: a second
   * click (a double click, another device) only says it's answered.
   */
  private async tipClick(interaction: RawInteraction, user: RawUser, kind: "f" | "u" | "s", action: string, bot: string) {
    const { db } = this.options;
    const tip = kind === "f" || (kind === "s" && action === "f") ? "follow_up" : kind === "s" && action === "w" ? "win_back" : "first_user";
    const { rows: [row] } = await db.query(`
      select d.name, n.answer, n.idea from app_bots b join discord_bots d using (bot)
        left join first_user_notices n on n.bot = b.bot and n.kind = $3 and n.via = 'dm' where b.bot = $1 and b.owner = $2`, [bot, user.id, tip]);
    if (!row) return void await this.followUp(interaction, "This isn't yours to answer.", true);
    /** The tip's answer, kept by the click that claims it: whether this one did (it then acts). */
    const claim = async (answer: TipAnswer) => {
      const { rowCount } = await db.query("update first_user_notices set answer = $3, answered_at = now() where bot = $1 and kind = $2 and answer is null", [bot, tip, answer]);
      if (rowCount) void opsEvent(db, "tip_answered", bot, { owner: user.id, kind: tip, answer });
      return !!rowCount;
    };
    const already = () => this.settleCard(interaction, "-# Already answered.");
    if (kind === "s") {
      // Opting out always wins, on a card answered already too (another button, another device): tips go off; it's the
      // tip's answer only when it had none.
      await db.query("update users set notify_tips = false where id = $1", [user.id]);
      await claim("stopped");
      return void await this.settleCard(interaction, "-# You won't get these tips anymore. To turn them back on, open camel bots and click your avatar.");
    }
    if (row.answer) return void await already();
    if (kind === "f" && action === "n") {
      if (!await claim("dismissed")) return void await already();
      return void await this.settleCard(interaction, "-# Not now");
    }
    if (kind === "f" && action === "p") {
      // Posted once however often it's clicked (its claim on the go-live row); the answer is kept once.
      let posted: HelloPosted;
      // The go-live DM card, if still open, says so too.
      try { posted = await this.postOffer(user.id, bot, { tip: true }); }
      catch (error) {
        if (error instanceof ApiError) return void await this.followUp(interaction, error.message, true);
        throw error;
      }
      if ("refused" in posted) return void await this.followUp(interaction, posted.refused, true);
      if ("closed" in posted) return void await this.followUp(interaction, posted.closed, true);
      await claim("posted");
      return void await this.settleCard(interaction, `✅ Posted in <#${posted.posted.channel.id}>.\n${posted.posted.url}`);
    }
    if (kind !== "u" || action !== "o" || !interaction.channel_id) return;
    if (!this.builder) return void await this.followUp(interaction, "camel-builder isn't available here.", true);
    if (!await claim("other")) return void await already();
    await this.settleCard(interaction, "-# Asked camel-builder, below.");
    await this.builder.about(user, interaction.channel_id, row.name, interaction.locale);
  }
}
