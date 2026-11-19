/**
 * An agent turn's answer streamed into Discord (docs/agents.md, "Watching and streaming"): posted on its first text,
 * edited as it grows (at most every `editIntervalMs` per message), split into follow-ups past Discord's 2,000
 * characters, and finished with the outcome's whole text. The bot never touches it; the host makes every message, with
 * no mentions allowed.
 */
import { withoutInvites } from "../discord/camel-app-rules.ts";
import { dmDeliveryRefused, finalDmRefusal, type RequestOptions } from "../discord/rest.ts";
import type { Snowflake } from "../types.ts";
import { FILE_LIMITS, MessageFlags, PersonaGone, asPersonaReply, checkFiles, type BotDirectory, type DiscordRest, type Persona, type Personas } from "../discord/index.ts";
import type { StreamTarget } from "./agents.ts";

export const STREAM_LIMITS = Object.freeze({
  /** Characters a message holds before the rest goes on in the next one (Discord's limit is 2,000). */
  chunk: 1_900,
  /** Messages one turn may write; the rest is cut, with a note. */
  messages: 10,
  editIntervalMs: 1_200,
  /** How long an interaction's token is used: Discord's lasts 15 minutes. */
  interactionMs: 14 * 60_000,
  typingMs: 8_000,
});

const FENCE = /^\s*```/;

/**
 * Text as Discord messages of at most `size` characters: split at a line break (else a space) in the second half of
 * the room, and a code block that a split cuts is closed at the end of one message and reopened in the next.
 */
export function splitMessage(text: string, size: number = STREAM_LIMITS.chunk): string[] {
  const pieces: string[] = [];
  let rest = text;
  let fence: string | null = null;
  while (rest.length) {
    const prefix = fence ? `${fence}\n` : "";
    const room = size - prefix.length - 4;
    let piece: string;
    if (rest.length <= room) { piece = rest; rest = ""; }
    else {
      const window = rest.slice(0, room);
      const line = window.lastIndexOf("\n"), space = window.lastIndexOf(" ");
      const cut = line > room / 2 ? line : space > room / 2 ? space : room;
      piece = rest.slice(0, cut);
      rest = rest.slice(cut).replace(/^[\n ]/, "");
    }
    for (const line of piece.split("\n")) if (FENCE.test(line)) fence = fence ? null : line.trim();
    pieces.push(prefix + piece + (fence && rest ? "\n```" : ""));
  }
  return pieces;
}

/** An image the turn presented (present_file, `file_presented`): attached to its answer when it finishes. */
export interface PresentedImage { name: string; path: string; contentType: string; size: number; url?: string }

/** The images Discord shows inline, which a turn's answer takes. */
const IMAGE_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/** What a stream has written, as the turn's row keeps it (so another node can go on with it). */
export interface StreamState {
  dmFailure?: "failed" | "unreachable";
  /** Older turn rows kept only whether DM delivery had ended. */
  dmRefused?: boolean;
  target: StreamTarget;
  /** `webhook`: posted as the bot's persona (src/discord/personas.ts), through that webhook. */
  messages: Array<{ id: Snowflake; via: "hook" | "channel" | "webhook"; webhook?: Snowflake }>;
  /** Images presented so far, and whether they are attached (once, when the turn finishes). */
  images?: PresentedImage[];
  /** Builder files Discord cannot attach inline: shown with download links when the answer finishes. */
  linkedFiles?: string[];
  attached?: boolean;
  /** The images it could fetch, and so showed (by path): one that couldn't be isn't shown. */
  shown?: string[];
  /** The agent's tools' own lines for while they run (BotToolSpec.working), by tool name, as the turn started. */
  working?: Record<string, string>;
  /** A server invite link was taken out of the answer and its owner will be told (`noInvites`): once per turn. */
  inviteHeld?: boolean;
}

export interface TurnStreamOptions {
  bot: string;
  rest: Pick<DiscordRest, "post" | "patch" | "delete">;
  directory: Pick<BotDirectory, "recordSent">;
  state: StreamState;
  /** The chain depth its messages carry (src/discord/hear-bots.ts): 1 unless a bot's message started the turn. */
  depth?: number;
  dm?: boolean;
  /** interaction: its application and token, and until when the token may be used. */
  interaction?: { applicationId: Snowflake; token: string; until: number };
  /** Keep the state (a new message was written). */
  save: (state: StreamState) => Promise<void>;
  /**
   * A shared-app bot's personas (src/discord/personas.ts): in a server with other camel bots its channel messages go
   * under its own name and picture. `guild`: its channel's server (or how to find it); `replyLine`: what a reply's first message starts with,
   * as a persona's can't be a Discord reply.
   */
  personas?: { sends: Pick<Personas, "persona" | "send" | "edit" | "delete">; guild: Parameters<Personas["persona"]>[1]; replyLine?: string };
  /** Whose its persona requests are, for the guard on Discord's refusals (src/discord/invalid-requests.ts), as `rest`'s. */
  guard?: Pick<RequestOptions, "who" | "actor">;
  /** A presented image's bytes (its signed link), at most `maxBytes`. */
  download?: (image: PresentedImage, maxBytes: number) => Promise<Uint8Array>;
  /** A builder's non-image files, such as HTML and ZIP: fresh download links instead of silently dropping them. */
  fileLink?: (path: string) => Promise<string | null>;
  /**
   * A shared-app bot's answer in a DM (src/discord/dm-line.ts): each of its messages starts with this line, the bot's
   * name, as its other DM messages do. camel-builder's answers have none.
   */
  nameLine?: string;
  /** Told of each new message the answer posts (the DM counts, src/discord/dm-counts.ts). */
  posted?: () => void;
  /**
   * A Camel's-app bot's answer in a DM to someone other than its owner (docs/operations/camel-app-rules.md): server
   * invite links are taken out of it, and `held` is told the first time one is.
   */
  noInvites?: { held: () => void };
  /** Messages the answer may take (STREAM_LIMITS.messages by default), and the line ending the last when it's cut. */
  messages?: number;
  cut?: string;
  now?: () => number;
}

const NONE = { parse: [] as string[] };

export class TurnStream {
  private readonly options: TurnStreamOptions;
  private readonly state: StreamState;
  /** What each message shows now, as far as this node knows. */
  private readonly shown: string[] = [];
  private text = "";
  private status = "";
  private timer?: ReturnType<typeof setTimeout>;
  private typing?: ReturnType<typeof setInterval>;
  private lastFlush = 0;
  private flushing: Promise<void> = Promise.resolve();
  private stopped = false;
  private persona?: Promise<Persona | null>;

  constructor(options: TurnStreamOptions) {
    this.options = options;
    this.state = options.state;
  }

  get dmFailed() { return !!this.state.dmFailure || this.state.dmRefused === true; }

  private now() { return (this.options.now ?? Date.now)(); }
  private get hook() {
    const interaction = this.options.interaction;
    return interaction && this.now() < interaction.until ? `/webhooks/${interaction.applicationId}/${interaction.token}` : null;
  }

  /** Show Discord's typing indicator until the first message (a reply's or a channel's; an interaction shows "thinking…"). */
  start() {
    if (this.dmFailed || this.state.target.kind === "interaction" || this.state.messages.length) return;
    const type = () => {
      if (this.state.messages.length || this.stopped) return this.stopTyping();
      void this.options.rest.post(`/channels/${this.state.target.channel}/typing`).catch(() => {});
    };
    type();
    this.typing = setInterval(type, STREAM_LIMITS.typingMs);
    this.typing.unref?.();
  }

  private stopTyping() { clearInterval(this.typing); this.typing = undefined; }

  /** The answer so far, and what the turn is doing (a tool running), shown at most every editIntervalMs. */
  show(text: string, status = "") {
    if (this.stopped) return;
    this.text = text;
    this.status = status;
    if (this.timer) return;
    const wait = Math.max(0, this.lastFlush + STREAM_LIMITS.editIntervalMs - this.now());
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, wait);
    this.timer.unref?.();
  }

  /** The outcome's whole text, and a note under it (a stop, an error), written now; resolves once Discord has it. */
  async finish(text: string, note = "") {
    clearTimeout(this.timer);
    this.timer = undefined;
    const links = await Promise.all((this.state.linkedFiles ?? []).map(async path => {
      const name = (path.split("/").pop() || "file").replace(/[\s`<>]/g, " ");
      const url = await this.options.fileLink?.(path).catch(() => null);
      return url ? `Download ${name}: ${url}` : `The download for ${name} couldn't be made. Open your chat in camelBots to try again.`;
    }));
    this.text = [text, ...links].filter(Boolean).join("\n\n");
    this.status = note;
    await this.flush(true);
    this.stopped = true;
    this.stopTyping();
    await this.flushing;
    if (this.dmFailed) return;
    await this.attach().catch(async error => {
      await this.rememberDmRefusal(error);
      console.error(JSON.stringify({ type: "agent_stream_images_failed", bot: this.options.bot, error: (error as Error).message }));
    });
  }

  /**
   * A file the turn presented: an image (PNG, JPEG, WebP or GIF) is kept to attach to the answer, up to Discord's
   * count; builders show other files with download links.
   */
  async present(file: { path?: unknown; contentType?: unknown; size?: unknown } | undefined, url?: unknown) {
    const contentType = typeof file?.contentType === "string" ? file.contentType.split(";")[0]!.trim() : "";
    const images = this.state.images ??= [];
    if (typeof file?.path !== "string" || images.length + (this.state.linkedFiles?.length ?? 0) >= FILE_LIMITS.files || images.some(image => image.path === file.path) || this.state.linkedFiles?.includes(file.path)) return;
    if (!IMAGE_TYPES[contentType]) {
      if (this.options.fileLink) {
        (this.state.linkedFiles ??= []).push(file.path);
        await this.options.save(this.state);
      }
      return;
    }
    // A name Discord takes (files.ts): the path's last part, its extension the type's.
    const base = (file.path.split("/").pop() ?? "").replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "image";
    let name = `${base}.${IMAGE_TYPES[contentType]}`;
    for (let n = 2; images.some(image => image.name === name); n++) name = `${base}-${n}.${IMAGE_TYPES[contentType]}`;
    images.push({ name, path: file.path, contentType, size: typeof file.size === "number" ? file.size : 0, ...(typeof url === "string" ? { url } : {}) });
    await this.options.save(this.state).catch(() => {});
  }

  /** The presented images, on the answer's first message (or a message of their own where that can't be edited). */
  private async attach() {
    const images = this.state.images ?? [];
    if (!images.length || this.state.attached || !this.options.download) return;
    const { rest, bot } = this.options;
    const target = this.state.target;
    const files = [];
    const paths: string[] = [];
    let total = 0;
    let skipped = 0;
    for (const image of images) {
      if (image.size > FILE_LIMITS.bytes || total + image.size > FILE_LIMITS.totalBytes) { skipped++; continue; }
      try {
        const data = await this.options.download(image, FILE_LIMITS.bytes);
        if (total + data.byteLength > FILE_LIMITS.totalBytes) { skipped++; continue; }
        total += data.byteLength;
        files.push({ name: image.name, data, contentType: image.contentType });
        paths.push(image.path);
      } catch (error) {
        skipped++;
        console.error(JSON.stringify({ type: "agent_image_download_failed", bot, error: (error as Error).message }));
      }
    }
    this.state.attached = true;
    // An answer that was its images alone, none of which could be fetched: it says so, rather than nothing at all.
    if (!files.length && !this.state.messages.length) {
      const note = { content: this.lined("-# The image couldn't be shown."), allowed_mentions: NONE };
      const hook = this.hook;
      if (target.kind === "interaction" && hook) {
        await rest.patch(`${hook}/messages/@original`, { auth: false, body: note });
        this.options.posted?.();
      } else if (!(target.kind === "interaction" && target.ephemeral)) {
        const sent = await rest.post<{ id: Snowflake }>(`/channels/${target.channel}/messages`, {
          body: { ...note, ...(target.kind === "reply" && target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}) },
        });
        this.state.messages.push({ id: sent.id, via: "channel" });
        this.options.posted?.();
        await this.options.directory.recordSent(bot, target.channel, sent.id, this.options.depth).catch(() => {});
      }
    }
    if (files.length) {
      const checked = checkFiles(files);
      const body = { attachments: checked.map((file, id) => ({ id, filename: file.name })) };
      // A message of their own (not an edit of the answer's first, which keeps its content): the name line is its content.
      const alone = this.options.nameLine ? { ...body, content: this.options.nameLine } : body;
      const first = this.state.messages[0];
      const hook = this.hook;
      if ((first ? first.via === "hook" : target.kind === "interaction") && hook) {
        const sent = await rest.patch<{ id: Snowflake }>(`${hook}/messages/@original`, { auth: false, body: first ? body : alone, files: checked });
        if (!first) {
          this.state.messages.push({ id: sent.id, via: "hook" });
          this.options.posted?.();
          await this.options.directory.recordSent(bot, target.channel, sent.id, this.options.depth).catch(() => {});
        }
      } else if (first?.via === "channel") await rest.patch(`/channels/${target.channel}/messages/${first.id}`, { body, files: checked });
      else if (first?.via === "webhook") await this.options.personas!.sends.edit(first.webhook!, target.channel, first.id, { ...body, allowed_mentions: NONE }, checked, this.options.guard);
      // The interaction's token has run out (or nothing was written): a message of their own, unless it was private.
      else if (!(target.kind === "interaction" && target.ephemeral)) {
        const sent = await rest.post<{ id: Snowflake }>(`/channels/${target.channel}/messages`, {
          body: { ...alone, allowed_mentions: NONE, ...(target.kind === "reply" && target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}) }, files: checked,
        });
        this.state.messages.push({ id: sent.id, via: "channel" });
        this.options.posted?.();
        await this.options.directory.recordSent(bot, target.channel, sent.id, this.options.depth).catch(() => {});
      } else skipped += files.length;
      // Shown once Discord took them (a private answer whose token ran out shows none).
      if (skipped < images.length) this.state.shown = paths;
    }
    console.log(JSON.stringify({ type: "agent_stream_images", bot, attached: files.length, skipped }));
    await this.options.save(this.state);
  }

  /** Stop without writing more (the node is leaving: another one goes on from the turn's row). */
  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.stopTyping();
  }

  /** Whether the turn presented an image: its answer may then be the image alone. */
  get hasImages(): boolean { return !!this.state.images?.length; }

  get hasFiles(): boolean { return this.hasImages || !!this.state.linkedFiles?.length; }

  /** The paths of the images the turn presented and its answer showed (those that couldn't be fetched aren't). */
  get presented(): string[] { return this.state.shown ?? []; }

  /** The messages written, by id. */
  get messages(): Snowflake[] { return this.state.messages.map(message => message.id); }

  private async rememberDmRefusal(error: unknown) {
    if (!this.options.dm || !dmDeliveryRefused(error)) return;
    this.state.dmFailure = finalDmRefusal(error) ? "unreachable" : "failed";
    this.close();
    await this.options.save(this.state).catch(error => console.error(JSON.stringify({ type: "agent_stream_save_failed", bot: this.options.bot, error: (error as Error).message })));
  }

  private flush(final = false): Promise<void> {
    this.flushing = this.flushing.then(() => this.write(final)).catch(async error => {
      await this.rememberDmRefusal(error);
      console.error(JSON.stringify({ type: "agent_stream_failed", bot: this.options.bot, error: (error as Error).message }));
    });
    return this.flushing;
  }

  /** Text with the name line first, in a DM (`nameLine`). */
  private lined(text: string): string {
    return this.options.nameLine ? `${this.options.nameLine}\n${text}` : text;
  }

  /**
   * The pieces to show: the text split, the status line after it, and a note when there is more than fits; in a DM,
   * each starting with the name line (a chunk and the line fit Discord's 2,000 characters).
   */
  private pieces(): string[] {
    const clean = (text: string) => this.options.noInvites ? withoutInvites(text) : text;
    const text = clean(this.text.trim());
    // Only the answer's own links are told: a status line can name a site it reads ("reading discord.gg"). Saved with
    // the next message it writes, so a turn another node takes over isn't told again.
    if (text !== this.text.trim() && !this.state.inviteHeld) {
      this.state.inviteHeld = true;
      this.options.noInvites!.held();
    }
    const body = [text, this.status ? `-# ${clean(this.status)}` : ""].filter(Boolean).join("\n\n");
    if (!body) return [];
    // Again after splitting and cutting: a link glued to a long word reads as another site until a cut frees it.
    const pieces = splitMessage(body).map(clean);
    const most = this.options.messages ?? STREAM_LIMITS.messages;
    if (pieces.length <= most) return pieces.map(piece => this.lined(piece));
    const kept = pieces.slice(0, most);
    const cut = this.options.cut ?? "-# (cut: the answer is longer than Discord can show)";
    kept[most - 1] = `${clean(kept[most - 1]!.slice(0, STREAM_LIMITS.chunk - cut.length - 2))}\n${cut}`;
    return kept.map(piece => this.lined(piece));
  }

  private async write(final: boolean) {
    if (this.stopped || this.dmFailed) return;
    this.lastFlush = this.now();
    const pieces = this.pieces();
    const { rest, directory, bot } = this.options;
    const target = this.state.target;
    for (const [index, content] of pieces.entries()) {
      const message = this.state.messages[index];
      if (message) {
        if (this.shown[index] === content) continue;
        if (message.via === "hook") {
          const hook = this.hook;
          // The token has expired: what it wrote stays as it is.
          if (!hook) continue;
          await rest.patch(`${hook}/messages/${index === 0 ? "@original" : message.id}`, { auth: false, body: { content, allowed_mentions: NONE } });
        } else if (message.via === "webhook") {
          // Its webhook deleted: what it wrote stays as it is.
          await this.options.personas!.sends.edit(message.webhook!, target.channel, message.id, { content: this.withLine(index, content), allowed_mentions: NONE }, undefined, this.options.guard)
            .catch(error => { if (!(error instanceof PersonaGone)) throw error; });
        } else {
          await rest.patch(`/channels/${target.channel}/messages/${message.id}`, { body: { content, allowed_mentions: NONE } });
        }
        this.shown[index] = content;
        continue;
      }
      const posted = await this.post(index, content);
      if (!posted) return;
      this.state.messages.push(posted);
      this.options.posted?.();
      this.shown[index] = content;
      this.stopTyping();
      await directory.recordSent(bot, target.channel, posted.id, this.options.depth).catch(() => {});
      await this.options.save(this.state);
    }
    // The answer came out shorter than what streamed (text before a tool call, say): its extra messages go.
    if (!final || this.state.messages.length <= Math.max(1, pieces.length)) return;
    for (const message of this.state.messages.splice(Math.max(1, pieces.length))) {
      const hook = this.hook;
      if (message.via === "hook" && !hook) continue;
      await (message.via === "hook" ? rest.delete(`${hook}/messages/${message.id}`, { auth: false })
        : message.via === "webhook" ? this.options.personas!.sends.delete(message.webhook!, target.channel, message.id, this.options.guard)
        : rest.delete(`/channels/${target.channel}/messages/${message.id}`)).catch(() => {});
    }
    await this.options.save(this.state);
  }

  /** A persona's reply's first message's text, with its reply line on top (when it fits). */
  private withLine(index: number, content: string): string {
    const line = this.options.personas?.replyLine;
    if (index !== 0 || !line || this.state.target.kind !== "reply") return content;
    return asPersonaReply({ content, allowed_mentions: NONE }, line).content ?? content;
  }

  /**
   * A new message: the interaction's response or a follow-up while its token lasts, else in the channel (as the bot's
   * persona, in a server with other camel bots).
   */
  private async post(index: number, content: string): Promise<StreamState["messages"][number] | null> {
    const { rest } = this.options;
    const target = this.state.target;
    const body = { content, allowed_mentions: NONE };
    if (target.kind === "interaction") {
      const hook = this.hook;
      if (hook) {
        const sent = index === 0
          ? await rest.patch<{ id: Snowflake }>(`${hook}/messages/@original`, { auth: false, body })
          : await rest.post<{ id: Snowflake }>(hook, { auth: false, body: { ...body, ...(target.ephemeral ? { flags: MessageFlags.EPHEMERAL } : {}) } });
        return { id: sent.id, via: "hook" };
      }
      // A private answer cannot go on in the channel.
      if (target.ephemeral) return null;
    }
    const first = this.state.messages.length === 0;
    const personas = this.options.personas;
    if (personas) {
      this.persona ??= personas.sends.persona(this.options.bot, personas.guild, target.channel, undefined, this.options.guard);
      const persona = await this.persona;
      const id = persona && await personas.sends.send(persona, { content: this.withLine(index, content), allowed_mentions: NONE }, undefined, undefined, this.options.depth, this.options.guard);
      if (persona && id) return { id, via: "webhook", webhook: persona.webhook };
    }
    const sent = await rest.post<{ id: Snowflake }>(`/channels/${target.channel}/messages`, {
      body: { ...body, ...(first && target.kind === "reply" && target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}) },
    });
    return { id: sent.id, via: "channel" };
  }
}
