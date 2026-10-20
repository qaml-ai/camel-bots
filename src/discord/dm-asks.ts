/**
 * "Who's this for?" in DMs with camelBot, the shared app (docs/discord-ui.md, "DMs with camelBot"). camelBot holds what a
 * person types there (not a reply, not a forward) and asks who it's for, when:
 * - **another bot wrote**: a bot that chats in DMs, other than the one they talk to, messaged them in the last hour,
 *   after they last wrote (`DmTalk.lastBot`; a bot they just replied to counts, by its answer);
 * - **they were away**: they talk to a bot (not camel-builder) and last wrote 3 days ago or more.
 *
 * The question has a button per candidate (`dm:w:<first held message>:<bot>`, `@builder` for camel-builder): the bot
 * that wrote, the one they talk to, and camel-builder. Only bots that chat in DMs now are offered; with none, nothing is
 * asked. What they hold waits in Postgres (dm_held, migrations/117_dm_held.sql), one question per person: what they type
 * while it asks joins it, and its candidates merge. A question left 23 hours says "Not sent." and is dropped (Discord's
 * file links expire after about a day).
 *
 * A pick, on whichever node takes the click (the row is taken once):
 * - **the bot that just wrote**: it gets what was held, just that once, like a reply; who they talk to stays, and its
 *   answer carries **Talk to** (dm-chat.ts). The same bot picked at their next question switches them to it.
 * - **the bot or camel-builder they talk to**: it gets it, and nothing changes. camel-builder while they talk to a bot:
 *   just that once.
 * - **after 3 days away**: the pick is who they talk to from now on, with the switch box when that changes.
 * The question then says where it went, without buttons. A bot gets each held message as its own event, under its own
 * inbox key (`held:<message id>`, src/app/inbox.ts): once, whichever node delivers it, and after a restart; camel-builder
 * gets them through its receive path (src/app/builder-dm.ts), so its Terms card still comes first. A node that stops
 * before delivering a pick leaves it to another's sweep.
 *
 * **Bots that can't read.** They type (not a reply) after a bot that can't read DMs messaged them in the last hour, since
 * they last wrote: camel-builder gets it, after camelBot's grey line "remindy can't read messages, so this went to
 * camel-builder." Once per message of that bot (`DmTalk.cantRead`). A question, when one applies too, comes first.
 *
 * Own apps' bots have none of it: their DMs are their own app's.
 */
import type { Db } from "../db.ts";
import type { BotEvent, Snowflake } from "../types.ts";
import { ButtonStyle, ComponentType, MessageFlags, ResponseType, type RawInteraction, type RawMessage } from "./api.ts";
import type { BotDirectory, DmTalk } from "./directory.ts";
import { cantReadNow, type DmChat } from "./dm-chat.ts";
import type { DmCounter, DmKind } from "./dm-counts.ts";
import { escapeMarkdown } from "./dm-line.ts";
import { BUILDER, CAMEL, dmEvent, isForward, type DmRoute } from "./messages.ts";
import type { DiscordRest } from "./rest.ts";

export const DM_ASK_LIMITS = Object.freeze({
  /** Another bot that chats in DMs messaged them this recently, since they last wrote: asked. */
  otherBotMs: 3600_000,
  /** They talk to a bot and last wrote this long ago or more: asked. */
  awayMs: 3 * 86_400_000,
  /** A bot that can't read DMs messaged them this recently, since they last wrote: the note, and camel-builder. */
  cantReadMs: 3600_000,
  /** A question left this long says "Not sent.": Discord's file links expire after about a day. */
  expireMs: 23 * 3600_000,
  /** A pick still not delivered after this long (its node stopped) is delivered by a sweep. */
  redeliverMs: 60_000,
  /** Bots a question offers at most: camel-builder's button makes 5, a row's most. */
  bots: 4,
});

/** Our question's buttons: `dm:w:<first held message>:<bot>` (`@builder`: camel-builder). Caught before dm-chat.ts's. */
export const ASK_PREFIX = "dm:w:";
const ASK_ID = /^dm:w:(\d{1,20}):(@builder|[A-Za-z0-9_-]{1,64})$/;

/** The question. */
export const WHO_FOR = "Who's this for?";
/** The question once answered. */
export const sentTo = (name: string) => `Sent to ${escapeMarkdown(name)}.`;
/** The question left too long. */
export const NOT_SENT = "Not sent.";
/** camelBot's line before a DM that went to camel-builder after a bot that can't read DMs messaged them. */
export const cantReadSent = (name: string | null) => `-# ${name ? escapeMarkdown(name) : "That bot"} can't read messages, so this went to camel-builder.`;

const NONE = { parse: [] as string[] };
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** A held message as dm_held keeps it: what delivering it needs, as Discord sent it. */
export type HeldMessage = Pick<RawMessage, "id" | "channel_id" | "author" | "content" | "flags" | "attachments">;
const kept = ({ id, channel_id, author, content, flags, attachments }: RawMessage): HeldMessage =>
  ({ id, channel_id, author, content, ...(flags ? { flags } : {}), ...(attachments?.length ? { attachments } : {}) });

/** A dm_held row. `candidates`: the bots offered, in order (camel-builder is always offered, last). */
interface HeldRow {
  user_id: Snowflake; channel: Snowflake; first_message: Snowflake; messages: HeldMessage[]; candidates: string[]; away: boolean;
  ask: Snowflake | null; picked: string | null; switches: boolean | null;
}

/** What a pick is, counted as `picked_<kind>`, and whether they talk to it from now on. */
export type PickKind = { kind: "once" | "switch" | "same" | "builder"; switches: boolean };

/**
 * What picking `to` does (the file's comment): they talk to `now`; `away`, the question was asked after 3 days away;
 * `last`, the bot their held DMs went to just once at the question before.
 */
export function pickOf(to: string, now: string, away: boolean, last: string | null): PickKind {
  if (to === now) return { kind: to === BUILDER ? "builder" : "same", switches: false };
  if (to === BUILDER) return { kind: "builder", switches: away };
  if (away || last === to) return { kind: "switch", switches: true };
  return { kind: "once", switches: false };
}

export interface DmAsksOptions {
  db: Pick<Db, "query">;
  /** The shared app's REST client. */
  rest: DiscordRest;
  directory: BotDirectory;
  /** The switch box (a pick after 3 days away, the same bot twice), and camelBot's notes. */
  chat: Pick<DmChat, "switchTo" | "note">;
  /** A bot's events under an inbox key: written durably, run once into the bot (src/app/inbox.ts); false, a key seen before. */
  inbox: (key: string, events: BotEvent[]) => Promise<unknown>;
  /** camel-builder's receive path (src/app/builder-dm.ts): the Terms card first. */
  builder: (message: RawMessage) => void | Promise<void>;
  /**
   * Claims a key once across nodes (gateway-state.ts): a person's DM taken here (`MESSAGE_CREATE:<id>`, the gateway's
   * own claim, so another session's copy goes nowhere), a held message for camel-builder (`held:<id>`).
   */
  claim?: (key: string) => Promise<boolean>;
  dms?: DmCounter;
  /** How often the sweep looks for questions left too long and picks not delivered (30 s). */
  tickMs?: number;
  limits?: Partial<Record<keyof typeof DM_ASK_LIMITS, number>>;
  onError?: (error: unknown) => void;
}

export class DmAsks {
  readonly #o: DmAsksOptions;
  readonly #limits: Record<keyof typeof DM_ASK_LIMITS, number>;
  /** Deliveries under way here (after a click, or a sweep's), for drain and tests. */
  readonly #running = new Set<Promise<void>>();
  #timer?: ReturnType<typeof setInterval>;
  #sweeping?: Promise<void>;

  constructor(options: DmAsksOptions) {
    this.#o = options;
    this.#limits = { ...DM_ASK_LIMITS, ...options.limits };
  }

  #error(type: string, error: unknown) {
    (this.#o.onError ?? ((e) => console.error(JSON.stringify({ type, error: (e as Error).message }))))(error);
  }

  #count(kind: DmKind) {
    try { this.#o.dms?.add(kind); } catch { /* a count is never worth a message */ }
  }

  #track(work: Promise<void>) {
    this.#running.add(work);
    void work.finally(() => this.#running.delete(work));
  }

  /** Once the deliveries and the sweep under way are done (or failed). For drain and tests. */
  async settled(): Promise<void> {
    while (this.#running.size || this.#sweeping) await Promise.all([...this.#running, this.#sweeping]);
  }

  start() {
    this.#timer ??= setInterval(() => { this.#sweeping ??= this.sweep().finally(() => { this.#sweeping = undefined; }); }, this.#o.tickMs ?? 30_000);
    this.#timer.unref();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Their question waiting for a pick, if any. */
  async #pending(user: Snowflake): Promise<HeldRow | null> {
    const { rows: [row] } = await this.#o.db.query<HeldRow>("select * from dm_held where user_id = $1 and picked is null", [user]);
    return row ?? null;
  }

  /** Of `bots`, those that chat in DMs now, once each, and camel-builder last: whom a question offers. */
  async #offered(bots: Array<string | null>): Promise<string[]> {
    const offered: string[] = [];
    for (const bot of bots) {
      if (bot && bot !== BUILDER && !offered.includes(bot) && (await this.#o.directory.dmChats(bot))) offered.push(bot);
    }
    return [...offered, BUILDER];
  }

  /**
   * A person's typed DM, where `route` (messages.ts dmRoute) would send it: held while camelBot asks who it's for, or,
   * after a bot that can't read DMs, sent to camel-builder after the note. Whether it was taken here (false: route it as
   * usual). Taken, it is claimed first (`MESSAGE_CREATE:<id>`), so another session's copy of it goes nowhere.
   */
  async typed(message: RawMessage, route: DmRoute): Promise<boolean> {
    if (route.via === "reply" || route.via === "refused" || isForward(message)) return false;
    const { directory } = this.#o;
    const user = message.author.id;
    const limits = this.#limits;
    // Read before their question: #hold writes a question before when they wrote, so one asked meanwhile (for another
    // session's copy of this message, or the message before it) is seen here, never missed.
    const talk = await directory.dmTalk(user);
    const pending = await this.#pending(user);
    const now = Date.now();
    // A bot that no longer chats in DMs (the fallback) is never offered: they talk to camel-builder.
    const to = route.via === "fallback" ? BUILDER : talk?.to ?? BUILDER;
    const wrote = talk?.typedAt ?? 0;
    const other = talk?.lastBot && talk.lastBot.bot !== to && talk.lastBot.at > wrote && now - talk.lastBot.at < limits.otherBotMs ? talk.lastBot.bot : null;
    const away = to !== BUILDER && now - (talk?.typedAt ?? talk?.since ?? now) >= limits.awayMs;
    const offered = other || away ? await this.#offered([other, to]) : [BUILDER];
    // A case asks only while its own bot is offered.
    const why = { bot: !!other && offered.includes(other), away: away && offered.includes(to) };
    const asks = why.bot || why.away;
    const mute = talk?.cantRead;
    const cantRead = !pending && !asks && mute && mute.at > wrote && now - mute.at < limits.cantReadMs && !(await directory.dmChats(mute.bot)) ? mute : null;
    if (!pending && !asks && !cantRead) return false;
    if (this.#o.claim && !(await this.#o.claim(`MESSAGE_CREATE:${message.id}`))) return true;
    try {
      if (route.via === "fallback") {
        this.#count("fallback");
        await this.#o.chat.switchTo(user, message.channel_id, BUILDER);
      }
      if (pending) await this.#join(message, asks ? offered : []);
      else if (cantRead) await this.#cantRead(message, cantRead);
      else await this.#hold(message, offered, why);
    } catch (error) {
      this.#error("dm_ask_failed", error);
    }
    return true;
  }

  /** `message` held, and the question asked: whom it offers, and which case asked it. */
  async #hold(message: RawMessage, offered: string[], why: { bot: boolean; away: boolean }) {
    const { db, directory } = this.#o;
    const user = message.author.id, channel = message.channel_id;
    const bots = offered.filter((bot) => bot !== BUILDER).slice(0, this.#limits.bots);
    const { rowCount } = await db.query(
      "insert into dm_held (user_id, channel, first_message, messages, candidates, away) values ($1, $2, $3, $4, $5, $6) on conflict (user_id) do nothing",
      [user, channel, message.id, JSON.stringify([kept(message)]), JSON.stringify(bots), why.away]);
    // Another message of theirs was held just now: this one joins its question.
    if (!rowCount) return this.#join(message, offered);
    await directory.dmTyped(user);
    this.#count("held");
    if (why.bot) this.#count("asked_bot");
    if (why.away) this.#count("asked_away");
    let sent: { id: Snowflake };
    try {
      sent = await this.#o.rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { body: { content: WHO_FOR, components: [await this.#buttons(message.id, bots)], allowed_mentions: NONE } });
    } catch (error) {
      // Not asked: what it holds goes where it would have.
      this.#error("dm_ask_post_failed", error);
      const { rows: [row] } = await db.query<Pick<HeldRow, "messages">>(
        "delete from dm_held where user_id = $1 and first_message = $2 and ask is null and picked is null returning messages", [user, message.id]);
      for (const held of row?.messages ?? []) await this.#direct(held);
      return;
    }
    await directory.recordSent(CAMEL, channel, sent.id).catch(() => {});
    // What joined while it was posted shows too.
    const { rows: [row] } = await db.query<Pick<HeldRow, "candidates">>("update dm_held set ask = $3 where user_id = $1 and first_message = $2 returning candidates", [user, message.id, sent.id]);
    if (row && row.candidates.length !== bots.length) await this.#edit(channel, sent.id, message.id, row.candidates);
  }

  /** `message` joins their question, and its candidates merge (the question's buttons change with them). */
  async #join(message: RawMessage, offered: string[]) {
    const { db, directory } = this.#o;
    const user = message.author.id;
    const bots = offered.filter((bot) => bot !== BUILDER);
    const { rows: [row] } = await db.query<HeldRow & { was: number }>(`
      with before as (select jsonb_array_length(candidates) as was from dm_held where user_id = $1 and picked is null for update)
      update dm_held set messages = messages || $2::jsonb,
        candidates = candidates || coalesce((
          select jsonb_agg(bot order by n) from jsonb_array_elements($3::jsonb) with ordinality as offered(bot, n)
          where not dm_held.candidates @> jsonb_build_array(bot)), '[]'::jsonb)
      where user_id = $1 and picked is null
      returning channel, first_message, ask, candidates, (select was from before) as was`,
      [user, JSON.stringify([kept(message)]), JSON.stringify(bots)]);
    // Answered (or dropped) just now: it goes where they talk to now.
    if (!row) return this.#direct(kept(message));
    await directory.dmTyped(user);
    this.#count("held");
    if (row.ask && row.candidates.length !== row.was) await this.#edit(row.channel, row.ask, row.first_message, row.candidates);
  }

  /** The question's buttons: each bot offered (the first `bots` of them), then camel-builder. */
  async #buttons(first: Snowflake, bots: string[]): Promise<Record<string, unknown>> {
    const named: Array<{ id: string; name: string }> = [];
    for (const bot of bots.slice(0, this.#limits.bots)) {
      const name = (await this.#o.directory.bot(bot))?.name;
      if (name) named.push({ id: bot, name });
    }
    return {
      type: ComponentType.ACTION_ROW,
      components: [...named, { id: BUILDER, name: "camel-builder" }].map(({ id, name }) => ({
        type: ComponentType.BUTTON, style: ButtonStyle.secondary, label: name.slice(0, 80), custom_id: `${ASK_PREFIX}${first}:${id}`,
      })),
    };
  }

  /** The question's buttons as its candidates are now. */
  async #edit(channel: Snowflake, ask: Snowflake, first: Snowflake, bots: string[]) {
    await this.#o.rest.patch(`/channels/${channel}/messages/${ask}`, { body: { components: [await this.#buttons(first, bots)] } })
      .catch((error) => this.#error("dm_ask_edit_failed", error));
  }

  /** Typed after a bot that can't read DMs messaged them: camel-builder's, after the note (once per that bot's message). */
  async #cantRead(message: RawMessage, mute: NonNullable<DmTalk["cantRead"]>) {
    const { directory } = this.#o;
    await directory.dmTyped(message.author.id);
    if (await directory.dmNoted(message.author.id, mute.message)) {
      const name = (await directory.bot(mute.bot).catch(() => null))?.name ?? null;
      await this.#o.chat.note(message.channel_id, cantReadSent(name)).catch((error) => this.#error("dm_cant_read_note_failed", error));
      this.#count("cant_read");
    }
    this.#count("to_builder");
    await this.#o.builder(message);
  }

  /**
   * A held message to `to` (a bot, or camel-builder), once: a bot's event under its own inbox key, camel-builder's
   * claimed under it and then its receive path. Whether it went (false: it had before).
   */
  async #send(message: HeldMessage, to: string): Promise<boolean> {
    const key = `held:${message.id}`;
    if (to !== BUILDER) return (await this.#o.inbox(key, [dmEvent(message as RawMessage, to)])) !== false;
    if (this.#o.claim && !(await this.#o.claim(key))) return false;
    await this.#o.builder(message as RawMessage);
    return true;
  }

  /** A held message no question took (it couldn't be posted, or was answered just now): to who they talk to now. */
  async #direct(message: HeldMessage) {
    const talk = await this.#o.directory.dmTalk(message.author.id);
    const to = talk?.to && talk.to !== BUILDER && (await this.#o.directory.dmChats(talk.to)) ? talk.to : BUILDER;
    if (await this.#send(message, to)) this.#count(to === BUILDER ? "to_builder" : "to_bot_target");
  }

  /**
   * A click on a question's button (`dm:w:…`), by its person in their own DM, answered at once (Discord gives 3 s): the
   * row is taken (once, whichever node), the question says where it went, and what it held goes there after. A second
   * click, here or on another node, changes nothing; one on a question answered or dropped is out of date; a bot that
   * has stopped chatting in DMs since can't be picked.
   */
  async component(interaction: RawInteraction): Promise<Response> {
    const user = interaction.user ?? interaction.member?.user;
    const channel = interaction.channel_id ?? interaction.channel?.id;
    const [, first, to] = ASK_ID.exec(interaction.data?.custom_id ?? "") ?? [];
    const privately = (content: string) => json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: MessageFlags.EPHEMERAL, allowed_mentions: NONE } });
    if (!user || !channel || interaction.guild_id || !first || !to) return privately("This button isn't available here.");
    const { db, directory } = this.#o;
    const { rows: [held] } = await db.query<HeldRow>("select * from dm_held where user_id = $1 and first_message = $2", [user.id, first]);
    if (held?.picked) return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
    if (!held || (to !== BUILDER && !held.candidates.includes(to))) return privately("This question is out of date.");
    const name = to === BUILDER ? "camel-builder" : (await directory.bot(to))?.name ?? null;
    if (to !== BUILDER && !(name && (await directory.dmChats(to)))) return privately(cantReadNow(name));
    const talk = await directory.dmTalk(user.id);
    const pick = pickOf(to, talk?.to ?? BUILDER, held.away, talk?.picked ?? null);
    const { rowCount } = await db.query(
      "update dm_held set picked = $3, switches = $4, picked_at = now() where user_id = $1 and first_message = $2 and picked is null", [user.id, first, to, pick.switches]);
    if (!rowCount) return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
    await directory.dmPicked(user.id, pick.kind === "once" ? to : null).catch((error) => this.#error("dm_picked_failed", error));
    this.#count(`picked_${pick.kind}`);
    this.#track(this.#deliver({ ...held, picked: to, switches: pick.switches }));
    return json({ type: ResponseType.UPDATE_MESSAGE, data: { content: sentTo(name!), components: [], allowed_mentions: NONE } });
  }

  /** A pick's delivery: the switch first when it switches them (its box), then each held message, then the row goes. */
  async #deliver(row: HeldRow) {
    const to = row.picked!;
    try {
      if (row.switches) await this.#o.chat.switchTo(row.user_id, row.channel, to);
      for (const message of row.messages) if (await this.#send(message, to)) this.#count(to === BUILDER ? "to_builder" : "to_bot_held");
      await this.#o.db.query("delete from dm_held where user_id = $1 and first_message = $2 and picked is not null", [row.user_id, row.first_message]);
    } catch (error) {
      // Left picked: a sweep delivers it again (once each, by its keys).
      this.#error("dm_held_delivery_failed", error);
    }
  }

  /**
   * Questions left too long say "Not sent." and are dropped (with them, a pick of the same bot twice); picks whose node
   * stopped before delivering them are delivered here. Each row is taken by one node.
   */
  async sweep(): Promise<void> {
    const { db, rest, directory } = this.#o;
    try {
      const { rows: expired } = await db.query<Pick<HeldRow, "user_id" | "channel" | "ask">>(
        "delete from dm_held where picked is null and created_at < now() - $1 * interval '1 millisecond' returning user_id, channel, ask", [this.#limits.expireMs]);
      for (const row of expired) {
        this.#count("ask_expired");
        await directory.dmPicked(row.user_id, null).catch((error) => this.#error("dm_picked_failed", error));
        if (row.ask) await rest.patch(`/channels/${row.channel}/messages/${row.ask}`, { body: { content: NOT_SENT, components: [] } }).catch((error) => this.#error("dm_ask_expire_failed", error));
      }
      const { rows: stuck } = await db.query<HeldRow>(`
        update dm_held set picked_at = now() where user_id in (
          select user_id from dm_held where picked is not null and picked_at < now() - $1 * interval '1 millisecond' for update skip locked)
        returning *`, [this.#limits.redeliverMs]);
      for (const row of stuck) {
        const work = this.#deliver(row);
        this.#track(work);
        await work;
      }
    } catch (error) {
      this.#error("dm_asks_sweep_failed", error);
    }
  }
}
