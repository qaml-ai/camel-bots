/**
 * "Who's this for?" in DMs with camelBot, the shared app (docs/discord-ui.md, "DMs with camelBot"). camelBot holds what a
 * person types there (not a reply, not a forward) and asks who it's for, when:
 * - **another bot wrote**: a bot that chats in DMs, other than the one they talk to, messaged them in the last hour,
 *   after they last wrote (`DmTalk.lastBot`; a bot they just replied to counts, by its answer);
 * - **they were away**: they talk to a bot (not camel-builder) and last wrote 3 days ago or more, and switched to it
 *   before that (a switch is as good as writing). Not while they haven't written since that was kept (PR 2a).
 *
 * The question has a button per candidate (`dm:w:<first held message>:<bot>`, `@builder` for camel-builder): the bot
 * that wrote, the one they talk to, and camel-builder. Only bots that chat in DMs now are offered; with none, nothing is
 * asked. What they hold waits in Postgres (dm_held, migrations/117_dm_held.sql), one question per person: what they type
 * while it asks joins it, and a bot that wrote since gets a button (the bot they talk to always has one, first, then the
 * newest others, 4 bots in all). A held message they
 * delete leaves it (the question says "Not sent." once none is left); one they edit changes. A question not posted a
 * minute after a node began (it stopped) is posted by the next DM or sweep, or what it holds goes on to who they talk
 * to; a second question posted meanwhile says "Not sent." at once. Any row 23 hours old goes, its question saying "Not
 * sent." (Discord's file links expire after about a day), unless a live node began delivering it under 10 minutes ago.
 *
 * A pick, on whichever node takes the click (the row is taken once):
 * - **the bot that just wrote**: it gets what was held, just that once, like a reply; who they talk to stays, and its
 *   answer carries **Talk to** (dm-chat.ts). The same bot picked at their next question switches them to it.
 * - **the bot or camel-builder they talk to**: it gets it, and nothing changes. camel-builder while they talk to a bot:
 *   just that once.
 * - **after 3 days away**: the pick is who they talk to from now on, with the switch box when that changes.
 * A switch relabels the bots' buttons as any does (dm-chat.ts switchTo). The question then says where it went, without
 * buttons. The held messages go in the order they were sent: to a bot each as its own event, under its own inbox key
 * (`held:<message id>`, src/app/inbox.ts), once, whichever node delivers it, and after a restart; to camel-builder
 * through its receive path (src/app/builder-dm.ts), so its Terms card still comes first. The node delivering a pick
 * holds it while it lives (`nodes`); one that stopped, let it go after a failure, or took 10 minutes leaves it to a
 * sweep (the keys keep each message once, and a second switch changes nothing).
 *
 * **Bots that can't read.** Someone talking to camel-builder types (not a reply) after a bot that can't read DMs
 * messaged them in the last hour, since they last wrote: camel-builder gets it, after camelBot's grey line "remindy
 * can't read messages, so this went to camel-builder." Once per message of that bot (`DmTalk.cantRead`). A question,
 * when one applies too, comes first. Someone talking to a bot just goes on with it.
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
import type { RawMessageDelete, RawMessageUpdate } from "./guild-events.ts";
import { BUILDER, CAMEL, dmEvent, isForward, type BuilderVia, type DmRoute } from "./messages.ts";
import { AppDmsStopped } from "./dm-stops.ts";
import { finalDmRefusal, type DiscordRest } from "./rest.ts";

export const DM_ASK_LIMITS = Object.freeze({
  /** Another bot that chats in DMs messaged them this recently, since they last wrote: asked. */
  otherBotMs: 3600_000,
  /** They talk to a bot and last wrote (and switched) this long ago or more: asked. */
  awayMs: 3 * 86_400_000,
  /** A bot that can't read DMs messaged them this recently, since they last wrote: the note, and camel-builder. */
  cantReadMs: 3600_000,
  /** Any held row this old goes, its question saying "Not sent.": Discord's file links expire after about a day. */
  expireMs: 23 * 3600_000,
  /** A question a node began posting this long ago and didn't (it stopped) is taken over. */
  askingMs: 60_000,
  /** A pick let go after a failed delivery is tried again this long after. */
  redeliverMs: 60_000,
  /** A pick still not delivered this long after it was taken is taken again, whatever its node (one that couldn't let go). */
  stuckMs: 10 * 60_000,
  /** Bots a question offers at most (the one they talk to, then the newest): camel-builder's button makes 5, a row's most. */
  bots: 4,
});

/** Our question's buttons: `dm:w:<first held message>:<bot>` (`@builder`: camel-builder). Caught before dm-chat.ts's. */
export const ASK_PREFIX = "dm:w:";
const ASK_ID = /^dm:w:(\d{1,20}):(@builder|[A-Za-z0-9_-]{1,64})$/;

/** The question. */
export const WHO_FOR = "Who's this for?";
/** The question once answered. */
export const sentTo = (name: string) => `Sent to ${escapeMarkdown(name)}.`;
/** The question left too long, or with nothing left in it. */
export const NOT_SENT = "Not sent.";
/** camelBot's line before a DM that went to camel-builder after a bot that can't read DMs messaged them. */
export const cantReadSent = (name: string | null) => `-# ${name ? escapeMarkdown(name) : "That bot"} can't read messages, so this went to camel-builder.`;

const NONE = { parse: [] as string[] };
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** A held message as dm_held keeps it: what delivering it needs, as Discord sent it. */
export type HeldMessage = Pick<RawMessage, "id" | "channel_id" | "author" | "content" | "flags" | "attachments">;
const kept = ({ id, channel_id, author, content, flags, attachments }: RawMessage): HeldMessage =>
  ({ id, channel_id, author, content, ...(flags ? { flags } : {}), ...(attachments?.length ? { attachments } : {}) });
/** Held messages in the order they were sent (by id: two saved at once can land the other way round). */
const inOrder = (messages: HeldMessage[]) => [...messages].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));

/**
 * A dm_held row. `candidates`: the bots offered, in the order they came (camel-builder is always offered, last);
 * `talking_to`: the one of them they talk to, whose button is always shown.
 */
interface HeldRow {
  user_id: Snowflake; channel: Snowflake; first_message: Snowflake; messages: HeldMessage[]; candidates: string[]; talking_to: string | null;
  ask_refused: boolean;
  away: boolean; ask: Snowflake | null; picked: string | null; switches: boolean | null;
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
  /** This node, and its heartbeat's session (Ownership.sessionId): a pick it delivers is its own while it lives. */
  node: string;
  session: () => string;
  /** The shared app's REST client. */
  rest: DiscordRest;
  directory: BotDirectory;
  /** The switch box and the bots' buttons (a pick after 3 days away, the same bot twice), and camelBot's notes. */
  chat: Pick<DmChat, "switchTo" | "note">;
  /** A bot's events under an inbox key: written durably, run once into the bot (src/app/inbox.ts); false, a key seen before. */
  inbox: (key: string, events: BotEvent[]) => Promise<unknown>;
  /** camel-builder's receive path (src/app/builder-dm.ts), with how it came: the Terms card first. */
  builder: (message: RawMessage, via: BuilderVia) => void | Promise<void>;
  /** Claims a key once across nodes (gateway-state.ts): a held message for camel-builder (`held:<id>`). */
  claim?: (key: string) => Promise<boolean>;
  releaseClaim?: (key: string) => Promise<void>;
  dms?: DmCounter;
  /** How often the sweep looks for questions to post, picks to deliver and rows past their time (30 s). */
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
   * A person's typed DM, claimed by the gateway, where `route` (messages.ts dmRoute) would send it: held while camelBot
   * asks who it's for, or, after a bot that can't read DMs, sent to camel-builder after the note. `talk`: who they talk
   * to as dmRoute read it (read again when not given). Whether it was taken here (false: route it as usual). One taken
   * that can't be held is sent to who they talk to, never lost.
   */
  async typed(message: RawMessage, route: DmRoute, talkRead?: DmTalk | null): Promise<boolean> {
    if (route.via === "reply" || route.via === "refused" || isForward(message)) return false;
    const { directory } = this.#o;
    const user = message.author.id;
    const limits = this.#limits;
    const talk = talkRead === undefined ? await directory.dmTalk(user) : talkRead;
    // Postgres says with who they talk to whether a question waits; without that (no row yet), it is looked up.
    const pending = talk?.held === false ? null : await this.#pending(user);
    const now = Date.now();
    // A bot that no longer chats in DMs (the fallback) is never offered: they talk to camel-builder.
    const to = route.via === "fallback" ? BUILDER : talk?.to ?? BUILDER;
    // When they last wrote, kept before what they wrote went on (gateway.ts): a bot's answer to it is after it, or in
    // the same millisecond (the times are read to the millisecond).
    const wrote = talk?.typedAt ?? 0;
    const other = talk?.lastBot && talk.lastBot.bot !== to && talk.lastBot.at >= wrote && now - talk.lastBot.at < limits.otherBotMs ? talk.lastBot.bot : null;
    // Away: since they last wrote and since they switched to it, whichever is later.
    const away = to !== BUILDER && !!talk && talk.typedAt !== null && now - Math.max(talk.typedAt, talk.since) >= limits.awayMs;
    const offered = other || away ? await this.#offered([other, to]) : [BUILDER];
    // A case asks only while its own bot is offered.
    const why = { bot: !!other && offered.includes(other), away: away && offered.includes(to) };
    const asks = why.bot || why.away;
    const mute = talk?.cantRead;
    const cantRead = !pending && !asks && to === BUILDER && mute && mute.at >= wrote && now - mute.at < limits.cantReadMs && !(await directory.dmChats(mute.bot)) ? mute : null;
    if (!pending && !asks && !cantRead) return false;
    const taken = { kept: false };
    try {
      if (route.via === "fallback") {
        this.#count("fallback");
        await this.#o.chat.switchTo(user, message.channel_id, BUILDER);
      }
      if (pending) await this.#join(message, why.bot ? [other!] : [], taken);
      else if (cantRead) await this.#cantRead(message, cantRead, taken, route.via === "fallback" ? route.from : undefined);
      else await this.#hold(message, offered, to, why, taken);
    } catch (error) {
      this.#error("dm_ask_failed", error);
      // Not kept anywhere: it goes to who they talk to.
      const via: BuilderVia | undefined = route.via === "fallback" ? { via: "fallback", from: route.from } : undefined;
      if (!taken.kept) await this.#direct(kept(message), via).catch((failed) => this.#error("dm_ask_direct_failed", failed));
    }
    return true;
  }

  /**
   * `message` held, and the question asked: whom it offers, and which case asked it. The row first, then the question,
   * then when they wrote: a question that can't be posted sends what it holds on instead, and one a stopped node left
   * unposted is posted by whatever comes next (`#join`, `sweep`).
   */
  async #hold(message: RawMessage, offered: string[], to: string, why: { bot: boolean; away: boolean }, taken: { kept: boolean }) {
    const { db, directory } = this.#o;
    const user = message.author.id, channel = message.channel_id;
    const bots = offered.filter((bot) => bot !== BUILDER);
    const talkingTo = bots.includes(to) ? to : null;
    const { rowCount } = await db.query(
      "insert into dm_held (user_id, channel, first_message, messages, candidates, talking_to, away) values ($1, $2, $3, $4, $5, $6, $7) on conflict (user_id) do nothing",
      [user, channel, message.id, JSON.stringify([kept(message)]), JSON.stringify(bots), talkingTo, why.away]);
    // Another message of theirs was held just now: this one joins its question.
    if (!rowCount) return this.#join(message, why.bot ? bots.slice(0, 1) : [], taken);
    taken.kept = true;
    this.#count("held");
    if (why.bot) this.#count("asked_bot");
    if (why.away) this.#count("asked_away");
    await this.#ask({ user_id: user, channel, first_message: message.id, candidates: bots, talking_to: talkingTo });
    await directory.dmTyped(user);
  }

  /**
   * The question for a held row, posted (recorded as camelBot's own, so a reply to it counts as typed); what joined
   * while it was posted shows too. One Discord won't take asks nothing: what the row holds goes to who they talk to.
   */
  async #ask(row: Pick<HeldRow, "user_id" | "channel" | "first_message" | "candidates" | "talking_to">) {
    const { db, directory, rest } = this.#o;
    let sent: { id: Snowflake };
    try {
      sent = await rest.post<{ id: Snowflake }>(`/channels/${row.channel}/messages`, { dm: true, body: { content: WHO_FOR, components: [await this.#buttons(row)], allowed_mentions: NONE } });
    } catch (error) {
      this.#error("dm_ask_post_failed", error);
      if (error instanceof AppDmsStopped) return this.#defer(row, error);
      if (finalDmRefusal(error)) await db.query(
        "update dm_held set ask_refused = true where user_id = $1 and first_message = $2", [row.user_id, row.first_message]);
      return this.#sendOn(row);
    }
    await directory.recordSent(CAMEL, row.channel, sent.id).catch(() => {});
    const { rows: [now] } = await db.query<Pick<HeldRow, "candidates" | "talking_to">>(
      "update dm_held set ask = $3 where user_id = $1 and first_message = $2 and ask is null and picked is null returning candidates, talking_to", [row.user_id, row.first_message, sent.id]);
    // Another question won meanwhile, or the row was answered or emptied: this one asks nothing.
    if (!now) return void await rest.patch(`/channels/${row.channel}/messages/${sent.id}`, { dm: true, body: { content: NOT_SENT, components: [] } }).catch((error) => this.#error("dm_ask_close_failed", error));
    if (JSON.stringify(now.candidates) !== JSON.stringify(row.candidates)) await this.#edit(sent.id, { ...row, ...now });
  }

  async #defer(row: Pick<HeldRow, "user_id" | "first_message">, error: AppDmsStopped) {
    await this.#o.db.query("update dm_held set retry_at = $3 where user_id = $1 and first_message = $2", [row.user_id, row.first_message, error.until]);
  }

  /** After a refused question, deliver each held message to its current destination. A stop leaves the rest pending. */
  async #sendOn(row: Pick<HeldRow, "user_id" | "first_message">) {
    const { db } = this.#o;
    const { rows: [held] } = await db.query<Pick<HeldRow, "messages">>(
      "select messages from dm_held where user_id = $1 and first_message = $2 and ask is null and picked is null", [row.user_id, row.first_message]);
    const sent: Snowflake[] = [];
    for (const message of inOrder(held?.messages ?? [])) {
      try {
        await this.#direct(message);
        sent.push(message.id);
      } catch (error) {
        if (error instanceof AppDmsStopped) {
          await this.#defer(row, error);
          break;
        }
        if (finalDmRefusal(error)) sent.push(message.id);
        this.#error("dm_ask_send_on_failed", error);
      }
    }
    if (!sent.length) return;
    const { rows: [left] } = await db.query<{ left: number }>(`
      update dm_held set messages = coalesce((
        select jsonb_agg(m order by n) from jsonb_array_elements(messages) with ordinality as held(m, n) where not (m ->> 'id' = any($3::text[]))), '[]'::jsonb)
      where user_id = $1 and first_message = $2 and ask is null and picked is null
      returning jsonb_array_length(messages) as left`, [row.user_id, row.first_message, sent]);
    if (left?.left === 0) await db.query("delete from dm_held where user_id = $1 and first_message = $2 and ask is null and picked is null and messages = '[]'::jsonb", [row.user_id, row.first_message]);
  }

  /**
   * `message` joins their question, and `writers` (the bot that wrote since) come last in its candidates, the newest
   * with buttons. A question a stopped node left unposted is taken over and posted now.
   */
  async #join(message: RawMessage, writers: string[], taken: { kept: boolean }) {
    const { db, directory } = this.#o;
    const user = message.author.id;
    const { rows: [row] } = await db.query<HeldRow & { was: string[]; stale: boolean }>(`
      with before as (
        select candidates as was, ask is null and (retry_at is null or retry_at <= now()) and asking_at < now() - $4 * interval '1 millisecond' as stale
        from dm_held where user_id = $1 and picked is null for update)
      update dm_held set messages = messages || $2::jsonb,
        candidates = coalesce((
          select jsonb_agg(bot order by n) from jsonb_array_elements(candidates) with ordinality as was(bot, n)
          where not $3::jsonb @> jsonb_build_array(bot)), '[]'::jsonb) || $3::jsonb,
        asking_at = case when (select stale from before) then now() else asking_at end,
        retry_at = case when (select stale from before) then null else retry_at end
      where user_id = $1 and picked is null
      returning user_id, channel, first_message, ask, ask_refused, candidates, talking_to, (select was from before) as was, (select stale from before) as stale`,
      [user, JSON.stringify([kept(message)]), JSON.stringify(writers), this.#limits.askingMs]);
    if (!row) {
      // Answered (or dropped) just now: it goes to who they talk to now, when they wrote kept first, as the gateway does.
      await directory.dmTyped(user);
      await this.#direct(kept(message));
      taken.kept = true;
      return;
    }
    taken.kept = true;
    this.#count("held");
    if (row.stale) await (row.ask_refused ? this.#sendOn(row) : this.#ask(row));
    else if (row.ask && JSON.stringify(row.candidates) !== JSON.stringify(row.was)) await this.#edit(row.ask, row);
    await directory.dmTyped(user);
  }

  /**
   * The question's buttons: the bot they talk to (always: it's what the 3-day question is about), then the newest of
   * the other bots offered, `bots` in all, then camel-builder.
   */
  async #buttons(row: Pick<HeldRow, "first_message" | "candidates" | "talking_to">): Promise<Record<string, unknown>> {
    const { talking_to: to, first_message: first } = row;
    const others = row.candidates.filter((bot) => bot !== to);
    const shown = to && row.candidates.includes(to) ? [to, ...others.slice(-(this.#limits.bots - 1))] : others.slice(-this.#limits.bots);
    const named: Array<{ id: string; name: string }> = [];
    for (const bot of shown) {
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
  async #edit(ask: Snowflake, row: Pick<HeldRow, "channel" | "first_message" | "candidates" | "talking_to">) {
    await this.#o.rest.patch(`/channels/${row.channel}/messages/${ask}`, { dm: true, body: { components: [await this.#buttons(row)] } })
      .catch((error) => this.#error("dm_ask_edit_failed", error));
  }

  /**
   * Typed after a bot that can't read DMs messaged them: camel-builder's, after the note (once per that bot's message).
   * `moved`: the bot they talked to, when it had just stopped chatting in DMs (they were switched to camel-builder).
   */
  async #cantRead(message: RawMessage, mute: NonNullable<DmTalk["cantRead"]>, taken: { kept: boolean }, moved?: string) {
    const { directory } = this.#o;
    await directory.dmTyped(message.author.id);
    if (await directory.dmNoted(message.author.id, mute.message)) {
      const name = (await directory.bot(mute.bot).catch(() => null))?.name ?? null;
      await this.#o.chat.note(message.channel_id, cantReadSent(name)).catch((error) => this.#error("dm_cant_read_note_failed", error));
      this.#count("cant_read");
    }
    this.#count("to_builder");
    taken.kept = true;
    await this.#o.builder(message, { via: "cant_read", bot: mute.bot, ...(moved ? { moved } : {}) });
  }

  /**
   * A held message to `to` (a bot, or camel-builder), once: a bot's event under its own inbox key, camel-builder's
   * claimed under it and then its receive path, saying how it came (`via`; else as typed). Whether it went (false: it
   * had before).
   */
  async #send(message: HeldMessage, to: string, via: BuilderVia = { via: "typed" }): Promise<boolean> {
    const key = `held:${message.id}`;
    if (to !== BUILDER) return (await this.#o.inbox(key, [dmEvent(message as RawMessage, to)])) !== false;
    await this.#o.rest.checkDm();
    if (this.#o.claim && !(await this.#o.claim(key))) return false;
    try {
      await this.#o.builder(message as RawMessage, via);
    } catch (error) {
      if (error instanceof AppDmsStopped) await this.#o.releaseClaim?.(key);
      throw error;
    }
    return true;
  }

  /**
   * A message no question took (it couldn't be held or posted, or was answered just now): to who they talk to now.
   * `via`: how it came to camel-builder, when not as typed (the bot they talked to had just stopped chatting).
   */
  async #direct(message: HeldMessage, via?: BuilderVia) {
    const talk = await this.#o.directory.dmTalk(message.author.id);
    const to = talk?.to && talk.to !== BUILDER && (await this.#o.directory.dmChats(talk.to)) ? talk.to : BUILDER;
    if (await this.#send(message, to, via)) this.#count(to === BUILDER ? "to_builder" : "to_bot_target");
  }

  /**
   * A DM edited or deleted (the gateway's MESSAGE_UPDATE, MESSAGE_DELETE, MESSAGE_DELETE_BULK without a server): a held
   * message deleted leaves its question, which says "Not sent." once none is left; one edited is held as it reads now.
   * Bots get no DM edits or deletes.
   */
  async changed(type: string, change: RawMessageUpdate | RawMessageDelete): Promise<void> {
    const { db, rest } = this.#o;
    if (type === "MESSAGE_UPDATE") {
      const edit = change as RawMessageUpdate;
      if (typeof edit.content !== "string" || edit.author?.bot || edit.webhook_id) return;
      await db.query(`
        update dm_held set messages = (
          select jsonb_agg(case when m ->> 'id' = $2 then jsonb_set(m, '{content}', to_jsonb($3::text)) else m end order by n)
          from jsonb_array_elements(messages) with ordinality as held(m, n))
        where channel = $1 and picked is null and messages @> jsonb_build_array(jsonb_build_object('id', $2::text))`, [change.channel_id, edit.id, edit.content]);
      return;
    }
    const gone = (change as RawMessageDelete).ids ?? ((change as RawMessageDelete).id ? [(change as RawMessageDelete).id!] : []);
    if (!gone.length) return;
    const { rows } = await db.query<{ user_id: Snowflake; first_message: Snowflake; left: number }>(`
      update dm_held set messages = coalesce((
        select jsonb_agg(m order by n) from jsonb_array_elements(messages) with ordinality as held(m, n) where not (m ->> 'id' = any($2::text[]))), '[]'::jsonb)
      where channel = $1 and picked is null and exists (select 1 from jsonb_array_elements(messages) m where m ->> 'id' = any($2::text[]))
      returning user_id, first_message, jsonb_array_length(messages) as left`, [change.channel_id, gone]);
    for (const row of rows) {
      if (row.left) continue;
      const { rows: [closed] } = await db.query<Pick<HeldRow, "channel" | "ask">>(
        "delete from dm_held where user_id = $1 and first_message = $2 and picked is null and messages = '[]'::jsonb returning channel, ask", [row.user_id, row.first_message]);
      if (closed?.ask) await rest.patch(`/channels/${closed.channel}/messages/${closed.ask}`, { dm: true, body: { content: NOT_SENT, components: [] } }).catch((error) => this.#error("dm_ask_close_failed", error));
    }
  }

  /**
   * A click on a question's button (`dm:w:…`), by its person in their own DM, answered at once (Discord gives 3 s): the
   * row is taken (once, whichever node, held by this node while it lives), the question says where it went, and what
   * it held goes there after. A second click, here or on another node, changes nothing; one on a question answered or
   * dropped is out of date; a bot that has stopped chatting in DMs since can't be picked.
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
    const { rowCount } = await db.query(`
      update dm_held set picked = $3, switches = $4, picked_at = now(), picked_node = $5, picked_session = $6
      where user_id = $1 and first_message = $2 and picked is null`, [user.id, first, to, pick.switches, this.#o.node, this.#o.session()]);
    if (!rowCount) return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
    await directory.dmPicked(user.id, pick.kind === "once" ? to : null).catch((error) => this.#error("dm_picked_failed", error));
    this.#count(`picked_${pick.kind}`);
    this.#track(this.#deliver({ ...held, picked: to, switches: pick.switches }));
    return json({ type: ResponseType.UPDATE_MESSAGE, data: { content: sentTo(name!), components: [], allowed_mentions: NONE } });
  }

  /**
   * A pick's delivery: the switch first when it switches them (its box, the bots' buttons), then each held message in
   * the order they were sent, then the row goes. A failure lets the row go: a sweep delivers it again, each message once.
   */
  async #deliver(row: HeldRow) {
    const to = row.picked!;
    const { db } = this.#o;
    try {
      if (row.switches) await this.#o.chat.switchTo(row.user_id, row.channel, to);
      const via: BuilderVia = { via: "pick", offered: row.candidates, switched: !!row.switches };
      for (const message of inOrder(row.messages)) {
        try {
          if (await this.#send(message, to, via)) this.#count(to === BUILDER ? "to_builder" : "to_bot_held");
        } catch (error) {
          if (!finalDmRefusal(error)) throw error;
          // A later message may still fail transiently. Its retry must skip this one.
          await db.query(`update dm_held set messages = coalesce((select jsonb_agg(m order by n)
            from jsonb_array_elements(messages) with ordinality as items(m,n) where m ->> 'id' <> $3), '[]'::jsonb)
            where user_id = $1 and first_message = $2 and picked is not null`, [row.user_id, row.first_message, message.id]);
          this.#error("dm_held_refused", error);
        }
      }
      await db.query("delete from dm_held where user_id = $1 and first_message = $2 and picked is not null", [row.user_id, row.first_message]);
    } catch (error) {
      this.#error("dm_held_delivery_failed", error);
      await db.query("update dm_held set picked_node = null, picked_session = null, retry_at = $3 where user_id = $1 and first_message = $2 and picked is not null", [row.user_id, row.first_message, error instanceof AppDmsStopped ? error.until : null])
        .catch((failed) => this.#error("dm_held_release_failed", failed));
    }
  }

  /**
   * Each row is taken by one node: any row 23 hours old goes, its question saying "Not sent." (picked or not: held text
   * is kept no longer), but one a live node began delivering under 10 minutes ago, which it finishes; a question a node
   * began posting a minute ago and didn't is posted, or what it holds sent on; a pick let go after a failure, whose
   * node is gone (its heartbeat in `nodes`), or taken 10 minutes ago and still here (a node that couldn't let it go)
   * is delivered here.
   */
  async sweep(): Promise<void> {
    const { db, rest, directory } = this.#o;
    const limits = this.#limits;
    try {
      const { rows: expired } = await db.query<Pick<HeldRow, "user_id" | "channel" | "ask" | "picked">>(`
        delete from dm_held h where retry_at is null and created_at < now() - $1 * interval '1 millisecond'
          and not (picked is not null and picked_at > now() - $2 * interval '1 millisecond' and exists (
            select 1 from nodes n where n.node = h.picked_node and n.session = h.picked_session and n.expires_at > now()))
        returning user_id, channel, ask, picked`, [limits.expireMs, limits.stuckMs]);
      for (const row of expired) {
        this.#count("ask_expired");
        if (!row.picked) await directory.dmPicked(row.user_id, null).catch((error) => this.#error("dm_picked_failed", error));
        if (row.ask) await rest.patch(`/channels/${row.channel}/messages/${row.ask}`, { dm: true, body: { content: NOT_SENT, components: [] } }).catch((error) => this.#error("dm_ask_expire_failed", error));
      }
      const { rows: unasked } = await db.query<HeldRow>(`
        update dm_held set asking_at = now(), retry_at = null where user_id in (
          select user_id from dm_held where ask is null and picked is null and (retry_at is null or retry_at <= now()) and asking_at < now() - $1 * interval '1 millisecond' for update skip locked)
        returning *`, [limits.askingMs]);
      for (const row of unasked) await (row.ask_refused ? this.#sendOn(row) : this.#ask(row));
      const { rows: stuck } = await db.query<HeldRow>(`
        update dm_held set picked_node = $1, picked_session = $2, picked_at = now(), retry_at = null where user_id in (
          select user_id from dm_held h where picked is not null and (retry_at is null or retry_at <= now()) and (
            (picked_node is null and picked_at < now() - $3 * interval '1 millisecond')
            or picked_at < now() - $4 * interval '1 millisecond'
            or (picked_node is not null and not exists (
              select 1 from nodes n where n.node = h.picked_node and n.session = h.picked_session and n.expires_at > now())))
          for update skip locked)
        returning *`, [this.#o.node, this.#o.session(), limits.redeliverMs, limits.stuckMs]);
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
