import { createHash } from "node:crypto";
import type { Db } from "../db.ts";
import type { BotManifest, Snowflake } from "../types.ts";
import { BUILDER, ButtonStyle, ComponentType, DiscordApiError, MessageFlags, ResponseType, containsToken, type DiscordRest, type RawInteraction } from "../discord/index.ts";
import type { PostResult } from "../discord/post-as.ts";
import { opsEvent } from "../ops/events.ts";
import { ApiError, badRequest, notFound } from "./http.ts";
import { HELLO_ASK } from "../shared/hello.ts";

/**
 * First real users (docs/operations/owner-notices.md, "First real users"; migrations/116_first_users.sql). Owners whose
 * bot gets used by people other than themselves come back far more often, so each new bot is helped to its first users.
 *
 * - Its go-live: a bot's first channel (Bots.bind) is a bot_go_lives row. An owner's first go-live puts them in the A/B
 *   test (first_users_owners): half of them, by a salted hash of their id (`firstUsersArm`), are the test arm.
 * - Its hello, at a test-arm bot's first go-live, once: the bot offers to say hi in the channel it was added to, in its
 *   own name and picture, with words made from its commands (`helloText`). Where camel-builder's add card was the path,
 *   its turn resumes, so camel-builder offers it (post_hello's card: Post it, Copy it, Not now; a reply changes the words
 *   or the channel). Otherwise the web's "added to Discord" screen and a DM card from camelBot offer it, and camel-builder
 *   changes it when asked. Whatever happens is kept, with when: offered (shown), posted, copied, dismissed.
 * - The post (`post`) goes as the bot would post there (src/discord/post-as.ts): mentioning no one, checked first that
 *   its app may send there, and recorded as the bot's, so replies reach it.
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
 * to camel-builder there); a DM card from camelBot says to ask camel-builder, with a button that opens the chat (a DM
 * reply goes to the bot whose command they used last). The web's success screen says it in its own layout.
 */
export function offerText(draft: HelloDraft, where: "builder" | "dm"): string {
  const name = draft.bot.name;
  const channel = where === "dm" ? `<#${draft.channel.id}>` : `#${draft.channel.name}`;
  const change = where === "dm" ? "Ask camel-builder to change the words or the channel." : "Reply to change the words or the channel.";
  return `${name} is live in ${draft.guild.name}. Want ${name} to say hi so your group knows it's there? It would post this in ${channel}. ${change}`;
}

/** Why a hello can't go where it would: what the bot's role lacks there, and who can allow it. */
export function refusalText(draft: HelloDraft, missing: string[]): string {
  const role = draft.appName ?? "camelBot";
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0] ?? "Send Messages";
  return `${draft.bot.name} can't post in #${draft.channel.name}. Its role, ${role}, needs ${list} there. Someone who manages ${draft.guild.name} can allow ${missing.length > 1 ? "them" : "it"} in the channel's settings, under Permissions.`;
}

/** The chat with camel-builder about a bot, with `ask` in the message box after its @name (web/src/router.tsx `ask`). */
export const askUrl = (publicUrl: string, bot: string, ask: string) => {
  const url = new URL(`/bots/${encodeURIComponent(bot)}`, publicUrl);
  url.searchParams.set("ask", ask);
  return url.toString();
};

export type HelloAction = "shown" | "copied" | "dismissed";
const HELLO_EVENTS = { shown: "hello_shown", copied: "hello_copied", dismissed: "hello_dismissed" } as const;
export type HelloPosted = { posted: { channel: { id: Snowflake; name: string }; message: Snowflake; url: string } } | { refused: string };

export interface FirstUsersOptions {
  db: Db;
  publicUrl: string;
  /** The shared app's REST client and id: DM cards, and answers to their buttons. */
  rest: DiscordRest;
  applicationId: Snowflake;
  /** Post as a bot (src/discord/post-as.ts `postAsBot`). */
  post(bot: string, channel: Snowflake, content: string): Promise<PostResult>;
  /** A server's text channels the bot's app can view (Bots.channels), to find one by name. */
  channels?(bot: string, guild: Snowflake): Promise<Array<{ id: Snowflake; name: string }>>;
  /** Records the DM card as camel-builder's (BotDirectory.recordSent), so a reply to it goes there. */
  recordSent?(bot: string, channel: Snowflake, message: Snowflake): Promise<void>;
}

const NONE = { parse: [] as string[] };
type Component = Record<string, unknown>;
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;
/** Each line of `text` as a Discord quote. */
const quoted = (text: string) => text.split("\n").map(line => `> ${line}`).join("\n");

/** Whether Discord won't deliver a DM from camel to them (owner-notices.ts `dmUnreachable`). */
const unreachable = (error: unknown) => error instanceof DiscordApiError && (error.code === 50007 || error.code === 50278);

export class FirstUsers {
  readonly options: FirstUsersOptions;

  constructor(options: FirstUsersOptions) { this.options = options; }

  /**
   * A bot was added to a channel (Bots.bind): its first go-live is kept, where (`channel`: the one it was added to; for
   * every channel of a server, the one its hello would go to), and its owner's first puts them in the test. Whether
   * this was its first.
   */
  async wentLive(bot: string, owner: string, guild: Snowflake, channel: Snowflake | null): Promise<boolean> {
    const { db } = this.options;
    const { rowCount } = await db.query(
      "insert into bot_go_lives (bot, owner, guild, channel) values ($1, $2, $3, $4) on conflict (bot) do nothing", [bot, owner, guild, channel]);
    if (!rowCount) return false;
    // Their first: no other bot of theirs went live before (a prior one counts).
    const { rows: [row] } = await db.query(`
      with enrolled as (
        insert into first_users_owners (user_id, arm, bot)
        select $1, $2, $3 where not exists (select 1 from bot_go_lives where owner = $1 and bot <> $3)
        on conflict (user_id) do nothing returning arm)
      update bot_go_lives set arm = coalesce((select arm from enrolled), (select arm from first_users_owners where user_id = $1))
      where bot = $3 returning arm`, [owner, firstUsersArm(owner), bot]);
    void opsEvent(db, "bot_went_live", bot, { owner, guild, arm: row?.arm ?? null });
    return true;
  }

  /**
   * Where a bot's hello is offered, after it was added, by how the add happened: `builder` when camel-builder's add card
   * was the path (its turn goes on: `tellBuilder`), else `elsewhere` (the web's success screen, and a DM card from
   * camelBot now). Only a test-arm bot's first go-live, within FIRST_USERS.offerMinutes, once: the first to claim it
   * decides where. Whether this claimed it.
   */
  async offer(owner: string, bot: string, via: "builder" | "elsewhere"): Promise<boolean> {
    const { db } = this.options;
    const { rowCount } = await db.query(`
      update bot_go_lives set hello_via = $3 where bot = $1 and owner = $2 and arm = 'test' and not prior and hello_via is null
        and live_at > now() - make_interval(mins => $4)`, [bot, owner, via, FIRST_USERS.offerMinutes]);
    if (!rowCount) return false;
    void opsEvent(db, "hello_offered", bot, { owner, via });
    if (via === "elsewhere") {
      void this.draft(owner, bot).then(draft => this.dmCard(owner, draft))
        .catch(error => console.error(JSON.stringify({ type: "hello_dm_failed", bot, error: (error as Error).message })));
    }
    return true;
  }

  /**
   * camel-builder's add went through (request_install's answer, add_channel): the hello offered there, if this was the
   * bot's first go-live (claimed for camel-builder, unless the add's own route claimed it first), told once. The draft
   * camel-builder offers, or null.
   */
  async tellBuilder(owner: string, bot: string): Promise<HelloDraft | null> {
    const { db } = this.options;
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
    const { rows } = await this.options.db.query(`
      select 1 from bot_go_lives where bot = $1 and owner = $2 and hello_via = 'elsewhere' and posted_at is null and copied_at is null
        and dismissed_at is null and live_at > now() - make_interval(mins => $3)`, [bot, owner, FIRST_USERS.offerMinutes]);
    return rows.length ? this.draft(owner, bot) : null;
  }

  /**
   * A bot's hello as it would be posted: its words (`text`, else made from its commands) in a channel (`channel`, an id
   * or a name, in a server it is in; else the one it first went live in, else its first). 404 for a bot not theirs, 409
   * for one in no server, 400 for words or a channel that won't do.
   */
  async draft(owner: string, bot: string, wanted: { text?: string | undefined; channel?: string | undefined } = {}): Promise<HelloDraft> {
    const { db } = this.options;
    const { rows: [row] } = await db.query(`
      select d.bot, d.name, d.app, a.name as app_name, p.display_name, l.guild as live_guild, l.channel as live_channel, v.manifest, v.handlers
      from app_bots b join discord_bots d using (bot) left join discord_apps a on a.application_id = d.app left join bot_profiles p on p.bot = b.bot
        left join bot_go_lives l on l.bot = b.bot left join bot_releases r on r.bot = b.bot left join bot_versions v on v.bot = r.bot and v.version = r.version
      where b.bot = $1 and b.owner = $2`, [bot, owner]);
    if (!row) throw notFound("No such bot");
    const { rows: bindings } = await db.query<{ guild: string; channels: string[] }>("select guild, channels from discord_bindings where bot = $1 order by created_at, guild", [bot]);
    if (!bindings.length) throw new ApiError(409, "not_in_a_server", `@${row.name} isn't in a server yet. Add it to one first.`);
    const servers = bindings.map(binding => binding.guild);
    const hello: HelloBot = { name: row.name, displayName: row.app ? null : row.display_name, appName: row.app ? row.app_name : null };
    let text = helloText(hello, row.manifest, row.handlers);
    if (wanted.text !== undefined && wanted.text.trim()) {
      text = wanted.text.trim();
      if (text.length > FIRST_USERS.helloChars) throw badRequest(`A hello fits ${FIRST_USERS.helloChars.toLocaleString("en-US")} characters. This one has ${text.length}.`, "hello_too_long");
      if (containsToken(text)) throw badRequest("A hello can't contain a token.", "token_in_text");
    }
    const named = async (guild: string, channel: string) =>
      (await db.query("select name from bot_channels where channel = $1 and guild = $2", [channel, guild])).rows[0]?.name as string | undefined;
    let place: { guild: string; channel: { id: string; name: string } } | null = null;
    if (wanted.channel?.trim()) {
      const want = wanted.channel.trim().replace(/^<#(\d+)>$/, "$1").replace(/^#/, "");
      const byId = /^\d{15,21}$/.test(want);
      // Its servers, the one it went live in first.
      for (const guild of [...servers].sort((a, b) => Number(b === row.live_guild) - Number(a === row.live_guild))) {
        const known = byId ? await named(guild, want) : undefined;
        if (known) { place = { guild, channel: { id: want, name: known } }; break; }
        const listed = this.options.channels ? await this.options.channels(bot, guild).catch(() => []) : [];
        const found = listed.find(channel => byId ? channel.id === want : channel.name.toLowerCase() === want.toLowerCase());
        if (found) { place = { guild, channel: { id: found.id, name: found.name } }; break; }
      }
      if (!place) throw badRequest(`@${row.name} isn't in a server with ${byId ? "that channel" : `a channel called #${want}`}. Its hello can go in a channel of a server it's in.`, "unknown_channel");
    } else {
      const live = row.live_guild && row.live_channel && servers.includes(row.live_guild) ? { guild: row.live_guild as string, id: row.live_channel as string } : null;
      const first = live ?? (bindings[0].channels.length ? { guild: bindings[0].guild, id: bindings[0].channels[0] } : null);
      if (first) place = { guild: first.guild, channel: { id: first.id, name: (await named(first.guild, first.id)) ?? "its channel" } };
      else {
        // In every channel of its server: #general, else the first it can view.
        const listed = this.options.channels ? await this.options.channels(bot, bindings[0].guild).catch(() => []) : [];
        const pick = listed.find(channel => /general/i.test(channel.name)) ?? listed[0];
        if (!pick) throw new ApiError(409, "no_channel", `@${row.name} has no channel to post its hello in. Name one.`);
        place = { guild: bindings[0].guild, channel: pick };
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
   * Post a bot's hello, once per call, as the bot. Refused (nothing sent) when its app can't post there, saying why. A
   * post is kept on its go-live row (if it has one), and a DM card still open says so.
   */
  async post(owner: string, draft: HelloDraft, options: { settle?: boolean } = {}): Promise<HelloPosted> {
    const { db } = this.options;
    const result = await this.options.post(draft.bot.id, draft.channel.id, draft.text);
    if ("refused" in result) {
      void opsEvent(db, "hello_refused", draft.bot.id, { owner, missing: result.refused });
      return { refused: refusalText(draft, result.refused) };
    }
    const guild = result.guild ?? draft.guild.id;
    const url = `https://discord.com/channels/${guild}/${draft.channel.id}/${result.posted}`;
    await db.query(`
      update bot_go_lives set posted_at = coalesce(posted_at, now()), hello_channel = $3, hello_message = $4 where bot = $1 and owner = $2`,
      [draft.bot.id, owner, draft.channel.id, result.posted]);
    void opsEvent(db, "hello_posted", draft.bot.id, { owner });
    if (options.settle !== false) void this.settleDm(draft.bot.id, `✅ Posted in <#${draft.channel.id}>.`);
    return { posted: { channel: draft.channel, message: result.posted, url } };
  }

  /**
   * The offer's Post it (the web's success screen, the DM card): its hello as offered, posted once. Posted already (a
   * second click, another tab), its link again; a click while it posts waits for that one.
   */
  async postOffer(owner: string, bot: string, options: { settle?: boolean } = {}): Promise<HelloPosted> {
    const running = this.#posting.get(bot);
    if (running) return running;
    const posting = (async (): Promise<HelloPosted> => {
      const { rows: [done] } = await this.options.db.query(`
        select coalesce(c.guild, l.guild) as guild, l.hello_channel, l.hello_message, c.name from bot_go_lives l left join bot_channels c on c.channel = l.hello_channel
        where l.bot = $1 and l.owner = $2 and l.hello_message is not null`, [bot, owner]);
      if (done) {
        return { posted: { channel: { id: done.hello_channel, name: done.name ?? "its channel" }, message: done.hello_message, url: `https://discord.com/channels/${done.guild}/${done.hello_channel}/${done.hello_message}` } };
      }
      return this.post(owner, await this.draft(owner, bot), options);
    })();
    this.#posting.set(bot, posting);
    try { return await posting; }
    finally { this.#posting.delete(bot); }
  }

  /** Offers' posts under way on this node, by bot. */
  readonly #posting = new Map<string, Promise<HelloPosted>>();

  /**
   * What happened to an offer, kept the first time: `shown` (offered_at; only a bot it was offered for), `copied`,
   * `dismissed`. A DM card still open says so.
   */
  async record(owner: string, bot: string, action: HelloAction, options: { settle?: boolean } = {}): Promise<void> {
    const { db } = this.options;
    const column = action === "shown" ? "offered_at" : action === "copied" ? "copied_at" : "dismissed_at";
    const { rowCount } = await db.query(`
      update bot_go_lives set ${column} = now() where bot = $1 and owner = $2 and ${column} is null${action === "shown" ? " and hello_via is not null" : ""}`, [bot, owner]);
    if (!rowCount) return;
    void opsEvent(db, HELLO_EVENTS[action], bot, { owner });
    if (action !== "shown" && options.settle !== false) void this.settleDm(bot, action === "copied" ? "📋 Copied." : "-# Not now");
  }

  // --- The DM card ---

  /** The offer as a DM card from camelBot: Post it, Copy it, Not now, and Ask camel-builder (the chat, its box filled). */
  private async dmCard(owner: string, draft: HelloDraft) {
    const { db, rest, publicUrl } = this.options;
    const bot = draft.bot.id;
    const content = clip(`**${clip(offerText(draft, "dm"), 400)}**\n${quoted(draft.text)}`, 2_000);
    const components: Component[] = [{
      type: ComponentType.ACTION_ROW,
      components: [
        { type: ComponentType.BUTTON, style: ButtonStyle.success, label: "Post it", custom_id: `fu:h:p:${bot}` },
        { type: ComponentType.BUTTON, style: ButtonStyle.secondary, label: "Copy it", custom_id: `fu:h:c:${bot}` },
        { type: ComponentType.BUTTON, style: ButtonStyle.secondary, label: "Not now", custom_id: `fu:h:n:${bot}` },
        { type: ComponentType.BUTTON, style: ButtonStyle.link, label: "Ask camel-builder", url: askUrl(publicUrl, bot, HELLO_ASK) },
      ],
    }];
    let result: "sent" | "unreachable" | "failed" = "sent", channel: string | null = null, message: string | null = null;
    try {
      channel = (await rest.post<{ id: Snowflake }>("/users/@me/channels", { body: { recipient_id: owner } })).id;
      message = (await rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { body: { content, components, allowed_mentions: NONE, flags: MessageFlags.SUPPRESS_EMBEDS } })).id;
      await this.options.recordSent?.(BUILDER, channel, message).catch(() => {});
    } catch (error) {
      result = unreachable(error) ? "unreachable" : "failed";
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
      const current = await rest.get<{ content: string; components?: unknown[] }>(path);
      if (!current.components?.length) return;
      await rest.patch(path, { body: { content: `${current.content}\n${outcome}`, components: [], allowed_mentions: NONE } });
    } catch (error) {
      console.error(JSON.stringify({ type: "hello_dm_settle_failed", bot, error: (error as Error).message }));
    }
  }

  /**
   * A click on a DM card's button (custom ids `fu:h:<p|c|n>:<bot>`): acknowledged at once (Discord gives 3 s), then
   * done as the bot's owner, who must be the one clicking; the card then says how it went. Problems are told privately.
   */
  component(interaction: RawInteraction): Response {
    void this.click(interaction).catch(error => {
      console.error(JSON.stringify({ type: "hello_click_failed", error: (error as Error).message }));
      void this.followUp(interaction, "Something went wrong. Try again in a moment.", true);
    });
    return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
  }

  private followUp(interaction: RawInteraction, content: string, ephemeral: boolean) {
    return this.options.rest.post(`/webhooks/${this.options.applicationId}/${interaction.token}`, {
      auth: false, body: { content, allowed_mentions: NONE, ...(ephemeral ? { flags: MessageFlags.EPHEMERAL } : {}) },
    }).catch(error => console.error(JSON.stringify({ type: "hello_follow_up_failed", error: (error as Error).message })));
  }

  private settleCard(interaction: RawInteraction, outcome: string) {
    const content = `${interaction.message?.content ?? ""}\n${outcome}`.trim();
    return this.options.rest.patch(`/webhooks/${this.options.applicationId}/${interaction.token}/messages/@original`, { auth: false, body: { content, components: [], allowed_mentions: NONE } })
      .catch(error => console.error(JSON.stringify({ type: "hello_card_failed", error: (error as Error).message })));
  }

  private async click(interaction: RawInteraction) {
    const user = interaction.member?.user ?? interaction.user;
    const [, kind, action, bot] = (interaction.data?.custom_id ?? "").split(":");
    if (!user || kind !== "h" || !bot) return;
    const { rows: [row] } = await this.options.db.query(`
      select l.posted_at, l.copied_at, l.dismissed_at, l.hello_channel from app_bots b left join bot_go_lives l using (bot) where b.bot = $1 and b.owner = $2`, [bot, user.id]);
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
      // On its own, so it copies as it is.
      return void await this.followUp(interaction, draft.text, false);
    }
    if (action !== "p") return;
    const posted = await this.postOffer(user.id, bot, { settle: false });
    if ("refused" in posted) return void await this.followUp(interaction, posted.refused, true);
    await this.settleCard(interaction, `✅ Posted in <#${posted.posted.channel.id}>: ${posted.posted.url}`);
  }
}
