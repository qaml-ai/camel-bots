/**
 * DMs with camelBot, the shared app (docs/discord-ui.md, "DMs with camelBot"). camel-builder and every bot share one DM
 * chat there, so a person talks to one at a time: camel-builder, unless they switch to a bot that chats in DMs (its
 * manifest's `dmChat`: BotDirectory.dmChats). Where their DMs go is messages.ts `dmRoute`; this is what camelBot does
 * around it.
 *
 * - **The button.** Each bot's newest DM message has one (custom id `dm:b:<bot>` or `dm:t:<bot>`): **Back to
 *   camel-builder** while they talk to that bot, **Talk to aria** while they don't and it chats in DMs, none for a bot
 *   that can't. When the bot posts again the button moves to the new message, and the older one is fetched and edited
 *   without it. A new message with no room for it (5 rows, a layout near its 40 components, or a layout that shows its
 *   own files, whose components can't be sent back as Discord returns them) leaves it on the older one (`no_room`). A
 *   bot's edit that sets that message's components keeps it. All of it goes one at a time per DM, on this node, so it
 *   never races the bot's own edits there. A failed fetch or edit is logged and counted (`button_failed`). A bot's
 *   custom ids are always `b:` or `f:` (validate.ts), and the interactions endpoint refuses anything else before it
 *   reaches a bot: no bot can make or get ours.
 * - **Switching.** A click switches them and answers by editing the clicked message, its button flipped (Talk to aria
 *   becomes Back to camel-builder, and back), so a mistaken click is one click to undo. When they really switched, the
 *   switch box follows: "You're talking to aria now." under the bot's name and picture, and the button of the bot they
 *   talked to before gets its new label. A DM to a bot that no longer chats in DMs switches them to camel-builder the
 *   same way.
 * - **Notes.** "remindy can't read replies." for a reply that isn't sent. Notes and switch boxes are recorded as
 *   camelBot's own (CAMEL), so a reply to one counts as typed.
 *
 * Own apps' bots have none of it: their DMs are their own app's.
 */
import type { Db } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { ButtonStyle, ComponentType, Limits, MessageFlags, ResponseType, isSnowflake, type RawInteraction } from "./api.ts";
import type { BotDirectory, DmTalk } from "./directory.ts";
import type { DmCounter, DmKind } from "./dm-counts.ts";
import { escapeMarkdown } from "./dm-line.ts";
import { BUILDER, CAMEL } from "./messages.ts";
import { DiscordApiError, type DiscordRest } from "./rest.ts";
import { pictureUrl } from "./server-profiles.ts";
import { isLayout, type DiscordMessagePayload } from "./validate.ts";

type Component = Record<string, unknown>;
type Payload = Omit<DiscordMessagePayload, "files">;
const NONE = { parse: [] as string[] };
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** Our buttons' custom ids: `dm:b:<bot>` (back to camel-builder), `dm:t:<bot>` (talk to it). */
export const DM_PREFIX = "dm:";
const DM_ID = /^dm:([bt]):([A-Za-z0-9_-]{1,64})$/;

/** The switch box's text. */
export const talkingTo = (name: string) => `You're talking to ${escapeMarkdown(name)} now.`;
/** The note for a reply to a bot that doesn't chat in DMs, which isn't sent. */
export const cantReadReplies = (name: string | null) => `-# ${name ? escapeMarkdown(name) : "That bot"} can't read replies.`;
/** The note for Talk to on a bot that has stopped chatting in DMs since its button was put there. */
export const cantReadNow = (name: string | null) => `-# ${name ? escapeMarkdown(name) : "That bot"} can't read messages now.`;

/** A bot's button, in a row of its own: back to camel-builder (they talk to the bot), or talk to it. */
export function dmButtonRow(bot: { id: string; name: string }, back: boolean): Component {
  return {
    type: ComponentType.ACTION_ROW,
    components: [{ type: ComponentType.BUTTON, style: ButtonStyle.secondary, label: back ? "Back to camel-builder" : `Talk to ${bot.name}`, custom_id: `${DM_PREFIX}${back ? "b" : "t"}:${bot.id}` }],
  };
}

const ours = (component: unknown) => typeof (component as Component)?.custom_id === "string" && ((component as Component).custom_id as string).startsWith(DM_PREFIX);

/** A message's components without our button (its row, or the button alone in a row it shares), and whether it had it. */
export function withoutButton(components: unknown[]): { components: unknown[]; had: boolean } {
  let had = false;
  const kept = components.flatMap((component) => {
    const row = component as Component;
    if (row?.type !== ComponentType.ACTION_ROW || !Array.isArray(row.components) || !row.components.some(ours)) return [component];
    had = true;
    const rest = row.components.filter((child) => !ours(child));
    return rest.length ? [{ ...row, components: rest }] : [];
  });
  return { components: kept, had };
}

/** How many components a layout's count as (validate.ts): nested ones, a section's accessory, a row's buttons. */
function counted(components: unknown[]): number {
  let n = 0;
  for (const component of components) {
    if (!component || typeof component !== "object") continue;
    n++;
    const { components: children, accessory } = component as Component;
    if (Array.isArray(children)) n += counted(children);
    if (accessory) n += counted([accessory]);
  }
  return n;
}

/**
 * Whether components show a message's own files (`attachment://` as sent, Discord's attachment links or `attachment_id`
 * as fetched): a layout's components can't be sent again as Discord returns them without risking those.
 */
function showsFiles(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(showsFiles);
  const { url, attachment_id: attachment } = value as Component;
  if (attachment !== undefined) return true;
  if (typeof url === "string" && (url.startsWith("attachment://") || /^https:\/\/(cdn|media)\.discordapp\.(com|net)\/(ephemeral-)?attachments\//.test(url))) return true;
  return Object.values(value).some(showsFiles);
}

/**
 * Whether we may edit a message's components (take our button off, or put it on): never a layout that shows its own
 * files, whose components can't be sent back as Discord returns them.
 */
const editable = (message: Pick<Payload, "components" | "flags">) => !isLayout(message) || !showsFiles(message.components ?? []);

/**
 * `payload` with our button's row last, or null when it has no room: 5 rows; a layout's 40 components, or a layout
 * that shows its own files (moving the button off it later would mean sending its files' components back).
 */
export function withButton<P extends Pick<Payload, "components" | "flags">>(payload: P, row: Component): P | null {
  const components = payload.components ?? [];
  if (!editable(payload)) return null;
  if (isLayout(payload) ? counted(components) + counted([row]) > Limits.layoutComponents : components.length >= Limits.actionRows) return null;
  return { ...payload, components: [...components, row] };
}

/** An edit's body setting `components` on a message with `flags`: a layout's keeps its flag (Discord asks it on every edit). */
const componentsEdit = (components: unknown[], flags: number | undefined) =>
  ({ components, ...((flags ?? 0) & MessageFlags.IS_COMPONENTS_V2 ? { flags: MessageFlags.IS_COMPONENTS_V2 } : {}) });

/** A bot's message in a person's DM: whose DM (`user`, `channel`), the bot, and whether it chats in DMs. */
export interface DmSender {
  user: Snowflake;
  channel: Snowflake;
  bot: { id: string; name: string };
  chats: boolean;
}

export interface DmChatOptions {
  /** The shared app's REST client. */
  rest: DiscordRest;
  directory: BotDirectory;
  /** Where the switch box's pictures are served (`/bot-pictures/…`, the site's icon): the web app's public URL. */
  publicUrl?: string;
  /** Where bots' pictures are looked up (bot_profiles, app_bots); without it, the site's icon. */
  db?: Pick<Db, "query">;
  dms?: DmCounter;
  onError?: (error: unknown) => void;
}

export class DmChat {
  readonly #o: DmChatOptions;
  /** What is under way in each DM on this node, last first: the next waits for it. */
  readonly #queues = new Map<Snowflake, Promise<void>>();
  /** What clicks set off after their answer (the switch box, a relabel), until done. */
  readonly #after = new Set<Promise<void>>();

  constructor(options: DmChatOptions) {
    this.#o = options;
  }

  #error(type: string, error: unknown) {
    (this.#o.onError ?? ((e) => console.error(JSON.stringify({ type, error: (e as Error).message }))))(error);
  }

  #count(kind: DmKind) {
    try { this.#o.dms?.add(kind); } catch { /* a count is never worth a message */ }
  }

  /** Moving, keeping, flipping or relabelling a button failed (a fetch or an edit of a bot's DM message): logged and counted. */
  #failed(error: unknown) {
    this.#error("dm_button_failed", error);
    this.#count("button_failed");
  }

  /** Once everything under way is done (or failed): what clicks set off after their answer, and each DM's queue. For drain and tests. */
  async settled(): Promise<void> {
    while (this.#queues.size || this.#after.size) await Promise.all([...this.#queues.values(), ...this.#after]);
  }

  /** `work` once what is under way in `channel` (a DM) is done, failed or not. */
  queue<T>(channel: Snowflake, work: () => Promise<T>): Promise<T> {
    const run = (this.#queues.get(channel) ?? Promise.resolve()).then(work);
    const tail = run.then(() => {}, () => {});
    this.#queues.set(channel, tail);
    void tail.then(() => { if (this.#queues.get(channel) === tail) this.#queues.delete(channel); });
    return run;
  }

  /** Whether a bot chats in DMs now (BotDirectory.dmChats). */
  chats(bot: string): Promise<boolean> {
    return this.#o.directory.dmChats(bot);
  }

  /** Who they talk to, or undefined when it can't be read now: the bot's message goes on without its button. */
  #talk(user: Snowflake): Promise<DmTalk | null | undefined> {
    return this.#o.directory.dmTalk(user).catch((error) => { this.#failed(error); return undefined; });
  }

  /** The button a bot's DM message gets now: Back while they talk to it, Talk to while they don't and it chats, else none. */
  #row(talk: DmTalk | null | undefined, from: Pick<DmSender, "bot" | "chats">): Component | null {
    if (talk === undefined) return null;
    const back = (talk?.to ?? BUILDER) === from.bot.id;
    return back || from.chats ? dmButtonRow(from.bot, back) : null;
  }

  /**
   * A bot's new message in a person's DM, posted by `send`: with the bot's button when there is room (else `no_room`,
   * and the older message keeps it), which then leaves the older one. An ephemeral one gets none.
   */
  async post<T extends { id?: unknown } | null>(from: DmSender, payload: Payload, send: (payload: Payload) => Promise<T>): Promise<T> {
    if ((payload.flags ?? 0) & MessageFlags.EPHEMERAL) return send(payload);
    return this.queue(from.channel, async () => {
      const talk = await this.#talk(from.user);
      const row = this.#row(talk, from);
      const placed = row && withButton(payload, row);
      if (row && !placed) this.#count("no_room");
      const sent = await send(placed ?? payload);
      const id = sent && isSnowflake(sent.id) ? sent.id : null;
      if (id) await this.#posted(from, talk, id, !!placed).catch((error) => this.#failed(error));
      return sent;
    });
  }

  /**
   * A streamed answer's last message, once it is finished: the button goes on it now (a stream's messages have no
   * components while it writes them).
   */
  async place(from: DmSender, message: Snowflake): Promise<void> {
    await this.queue(from.channel, async () => {
      const talk = await this.#talk(from.user);
      const row = this.#row(talk, from);
      if (row) await this.#o.rest.patch(`/channels/${from.channel}/messages/${message}`, { body: { components: [row] } });
      await this.#posted(from, talk, message, !!row);
    }).catch((error) => this.#failed(error));
  }

  /** After a bot's new DM message `id`: the button's record, the older message without it, and who last messaged them. */
  async #posted(from: DmSender, talk: DmTalk | null | undefined, id: Snowflake, placed: boolean) {
    const { directory } = this.#o;
    const older = talk?.buttons[from.bot.id];
    if (placed) {
      await directory.setDmButton(from.user, from.bot.id, id);
      // Next in the DM's queue, not waited for: the bot's handler goes on, and its own edits there wait for it.
      if (older && older !== id) void this.queue(from.channel, () => this.#strip(from.channel, older)).catch((error) => this.#failed(error));
    }
    if (from.chats && (talk?.to ?? BUILDER) !== from.bot.id) await directory.dmFromBot(from.user, from.bot.id, id);
  }

  /** A bot's DM message as Discord has it now, or null when it is gone (deleted). */
  async #fetch(channel: Snowflake, message: Snowflake): Promise<{ components?: unknown[]; flags?: number } | null> {
    try { return await this.#o.rest.get(`/channels/${channel}/messages/${message}`); }
    catch (error) {
      if (error instanceof DiscordApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** Our button off a message, as Discord has it now. One gone (deleted), or a layout showing its files, is left. */
  async #strip(channel: Snowflake, message: Snowflake) {
    const current = await this.#fetch(channel, message);
    if (!current || !editable(current)) return;
    const { components, had } = withoutButton(current.components ?? []);
    if (had) await this.#o.rest.patch(`/channels/${channel}/messages/${message}`, { body: componentsEdit(components, current.flags) });
  }

  /**
   * A bot's edit of its message in a person's DM, made by `patch`: one that sets the components of the message with
   * its button keeps the button (left out, Discord keeps them as they are). With no room left, the button is gone, and
   * its next message gets it.
   */
  async edit(from: DmSender, message: Snowflake, body: Payload, patch: (body: Payload) => Promise<void>): Promise<void> {
    return this.queue(from.channel, async () => {
      if (body.components === undefined) return patch(body);
      const talk = await this.#talk(from.user);
      if (talk?.buttons[from.bot.id] !== message) return patch(body);
      const row = this.#row(talk, from);
      const kept = row && withButton(body, row);
      await patch(kept ?? body);
      if (!kept) await this.#o.directory.setDmButton(from.user, from.bot.id, null, message).catch((error) => this.#failed(error));
    });
  }

  /**
   * They talk to `to` (a bot, or camel-builder: BUILDER) from now on, in their DM `channel`. When that's a change, the
   * switch box says so, and the bot they talked to before gets its button's new label (none when it can't chat).
   * Returns who they talked to before.
   */
  async switchTo(user: Snowflake, channel: Snowflake, to: string): Promise<string> {
    const was = await this.#o.directory.switchDm(user, to);
    if (was === to) return was;
    await this.#box(channel, to).catch((error) => this.#error("dm_switch_box_failed", error));
    if (was !== BUILDER) await this.#relabel(user, channel, was).catch((error) => this.#failed(error));
    return was;
  }

  /** The switch box: "You're talking to aria now." under the bot's name and picture (camel-builder's: the site's icon). */
  async #box(channel: Snowflake, to: string) {
    const { rest, directory, publicUrl } = this.#o;
    const name = to === BUILDER ? "camel-builder" : (await directory.bot(to))?.name;
    if (!name) return;
    const picture = to === BUILDER ? null : await this.#picture(to);
    const icon = publicUrl ? new URL(picture ?? "/apple-touch-icon.png", publicUrl).toString() : null;
    const sent = await rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, {
      body: { embeds: [{ author: { name, ...(icon ? { icon_url: icon } : {}) }, description: talkingTo(name) }], allowed_mentions: NONE },
    });
    await directory.recordSent(CAMEL, channel, sent.id).catch(() => {});
  }

  /** A bot's picture's path, as its persona's (personas.ts): its look's, else its app picture's; null: none. */
  async #picture(bot: string): Promise<string | null> {
    if (!this.#o.db) return null;
    const { rows: [look] } = await this.#o.db.query<{ avatar_hash: string | null; picture_hash: string | null }>(
      "select p.avatar_hash, a.picture_hash from discord_bots d left join bot_profiles p using (bot) left join app_bots a using (bot) where d.bot = $1", [bot])
      .catch(() => ({ rows: [] as Array<{ avatar_hash: string | null; picture_hash: string | null }> }));
    return look ? pictureUrl(bot, look.avatar_hash ?? look.picture_hash ?? null) : null;
  }

  /** A bot's button (on its newest DM message) as it should be now: its label, or none when it can't chat. */
  async #relabel(user: Snowflake, channel: Snowflake, bot: string) {
    const { directory, rest } = this.#o;
    await this.queue(channel, async () => {
      const talk = await directory.dmTalk(user);
      const message = talk?.buttons[bot];
      if (!message) return;
      const profile = await directory.bot(bot);
      const row = profile && this.#row(talk, { bot: { id: bot, name: profile.name }, chats: await directory.dmChats(bot) });
      const current = await this.#fetch(channel, message);
      if (!current) return void await directory.setDmButton(user, bot, null, message);
      if (!editable(current)) return;
      const { components } = withoutButton(current.components ?? []);
      const next = row ? withButton({ components, flags: current.flags ?? 0 }, row) : null;
      await rest.patch(`/channels/${channel}/messages/${message}`, { body: componentsEdit(next?.components ?? components, current.flags) });
      if (!next) await directory.setDmButton(user, bot, null, message);
    });
  }

  /** A small grey note from camelBot in a DM (its text starts `-# `), recorded as camelBot's own: a reply to it counts as typed. */
  async note(channel: Snowflake, text: string): Promise<void> {
    const sent = await this.#o.rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { body: { content: text, allowed_mentions: NONE } });
    await this.#o.directory.recordSent(CAMEL, channel, sent.id).catch(() => {});
  }

  /** A reply to a bot that doesn't chat in DMs wasn't sent: the note says so. */
  async refused(channel: Snowflake, bot: string): Promise<void> {
    const name = (await this.#o.directory.bot(bot).catch(() => null))?.name ?? null;
    await this.note(channel, cantReadReplies(name));
  }

  /**
   * A click on our button (`dm:…`), answered at once (Discord gives 3 s), only in the person's own DM with the app and
   * on a message the ledger says is that bot's (else it is out of date). They're switched before the answer, so their
   * next DM goes there. The answer edits the clicked message, its button flipped: after Talk to aria it says Back to
   * camel-builder, after Back, Talk to aria, so a mistaken click is one click to undo. When that was a change, the switch
   * box follows, and the bot they talked to before gets its button's new label. Talk to on a bot that has stopped
   * chatting in DMs takes the button off and says so instead.
   */
  async component(interaction: RawInteraction): Promise<Response> {
    const user = interaction.user ?? interaction.member?.user;
    const channel = interaction.channel_id ?? interaction.channel?.id;
    const [, kind, bot] = DM_ID.exec(interaction.data?.custom_id ?? "") ?? [];
    const message = interaction.message;
    const privately = (content: string) => json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: MessageFlags.EPHEMERAL, allowed_mentions: NONE } });
    if (!user || !channel || interaction.guild_id || !kind || !bot || !message) return privately("This button isn't available here.");
    const { directory } = this.#o;
    if ((await directory.sentBy(channel, message.id)) !== bot) return privately("This button is out of date.");
    const profile = await directory.bot(bot);
    const talk = await directory.dmTalk(user.id);
    let then: () => Promise<unknown> = async () => {};
    let flipped: Component | null = null;
    if (kind === "t" && !(await directory.dmChats(bot))) {
      then = () => this.note(channel, cantReadNow(profile?.name ?? null));
    } else {
      const to = kind === "b" ? BUILDER : bot;
      const was = await directory.switchDm(user.id, to);
      if (profile && (kind === "t" || (await directory.dmChats(bot)))) flipped = dmButtonRow({ id: bot, name: profile.name }, kind === "t");
      if (was !== to) {
        this.#count("switch_button");
        // The clicked bot's own button is the answer's to change, not a relabel's.
        then = async () => {
          await this.#box(channel, to);
          if (was !== BUILDER && was !== bot) await this.#relabel(user.id, channel, was).catch((error) => this.#failed(error));
        };
      }
    }
    // The button's record: the clicked message keeps it (flipped), and an older record of the bot's loses it.
    const older = talk?.buttons[bot];
    if (flipped) {
      await directory.setDmButton(user.id, bot, message.id);
      if (older && older !== message.id) void this.queue(channel, () => this.#strip(channel, older)).catch((error) => this.#failed(error));
    } else await directory.setDmButton(user.id, bot, null, message.id);
    const after = then().then(() => {}, (error) => this.#error("dm_switch_failed", error));
    this.#after.add(after);
    void after.finally(() => this.#after.delete(after));
    // The message as Discord sent it, its button flipped (or gone). Without its components, or a layout showing its own
    // files (never one with our button), it is left as it is.
    const shown = { components: message.components ?? [], flags: message.flags ?? 0 };
    if (!Array.isArray(message.components) || !editable(shown)) {
      // Fetched and edited instead, as the record now says (a layout showing its files stays as it is).
      void this.#relabel(user.id, channel, bot).catch((error) => this.#failed(error));
      return json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE });
    }
    const { components } = withoutButton(message.components);
    const next = flipped ? withButton({ components, flags: shown.flags }, flipped) : null;
    return json({ type: ResponseType.UPDATE_MESSAGE, data: componentsEdit(next?.components ?? components, shown.flags) });
  }
}
