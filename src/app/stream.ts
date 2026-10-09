/**
 * An agent turn's answer streamed into Discord (docs/agents.md, "Watching and streaming"): posted on its first text,
 * edited as it grows (at most every `editIntervalMs` per message), split into follow-ups past Discord's 2,000
 * characters, and finished with the outcome's whole text. The bot never touches it; the host makes every message, with
 * no mentions allowed.
 */
import type { Snowflake } from "../types.ts";
import { MessageFlags, type BotDirectory, type DiscordRest } from "../discord/index.ts";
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

/** What a stream has written, as the turn's row keeps it (so another node can go on with it). */
export interface StreamState {
  target: StreamTarget;
  messages: Array<{ id: Snowflake; via: "hook" | "channel" }>;
}

export interface TurnStreamOptions {
  bot: string;
  rest: DiscordRest;
  directory: BotDirectory;
  state: StreamState;
  /** interaction: its application and token, and until when the token may be used. */
  interaction?: { applicationId: Snowflake; token: string; until: number };
  /** Keep the state (a new message was written). */
  save: (state: StreamState) => Promise<void>;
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

  constructor(options: TurnStreamOptions) {
    this.options = options;
    this.state = options.state;
  }

  private now() { return (this.options.now ?? Date.now)(); }
  private get hook() {
    const interaction = this.options.interaction;
    return interaction && this.now() < interaction.until ? `/webhooks/${interaction.applicationId}/${interaction.token}` : null;
  }

  /** Show Discord's typing indicator until the first message (a reply's or a channel's; an interaction shows "thinking…"). */
  start() {
    if (this.state.target.kind === "interaction" || this.state.messages.length) return;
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
    this.text = text;
    this.status = note;
    await this.flush(true);
    this.stopped = true;
    this.stopTyping();
    await this.flushing;
  }

  /** Stop without writing more (the node is leaving: another one goes on from the turn's row). */
  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.stopTyping();
  }

  /** The messages written, by id. */
  get messages(): Snowflake[] { return this.state.messages.map(message => message.id); }

  private flush(final = false): Promise<void> {
    this.flushing = this.flushing.then(() => this.write(final)).catch(error => {
      console.error(JSON.stringify({ type: "agent_stream_failed", bot: this.options.bot, error: (error as Error).message }));
    });
    return this.flushing;
  }

  /** The pieces to show: the text split, the status line after it, and a note when there is more than fits. */
  private pieces(): string[] {
    const body = [this.text.trim(), this.status ? `-# ${this.status}` : ""].filter(Boolean).join("\n\n");
    if (!body) return [];
    const pieces = splitMessage(body);
    if (pieces.length <= STREAM_LIMITS.messages) return pieces;
    const kept = pieces.slice(0, STREAM_LIMITS.messages);
    const last = kept[kept.length - 1];
    kept[kept.length - 1] = `${last.slice(0, STREAM_LIMITS.chunk - 60)}\n-# (cut: the answer is longer than Discord can show)`;
    return kept;
  }

  private async write(final: boolean) {
    if (this.stopped) return;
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
        } else {
          await rest.patch(`/channels/${target.channel}/messages/${message.id}`, { body: { content, allowed_mentions: NONE } });
        }
        this.shown[index] = content;
        continue;
      }
      const posted = await this.post(index, content);
      if (!posted) return;
      this.state.messages.push(posted);
      this.shown[index] = content;
      this.stopTyping();
      await directory.recordSent(bot, target.channel, posted.id).catch(() => {});
      await this.options.save(this.state);
    }
    // The answer came out shorter than what streamed (text before a tool call, say): its extra messages go.
    if (!final || this.state.messages.length <= Math.max(1, pieces.length)) return;
    for (const message of this.state.messages.splice(Math.max(1, pieces.length))) {
      const hook = this.hook;
      if (message.via === "hook" && !hook) continue;
      await (message.via === "hook" ? rest.delete(`${hook}/messages/${message.id}`, { auth: false }) : rest.delete(`/channels/${target.channel}/messages/${message.id}`)).catch(() => {});
    }
    await this.options.save(this.state);
  }

  /** A new message: the interaction's response or a follow-up while its token lasts, else in the channel. */
  private async post(index: number, content: string): Promise<{ id: Snowflake; via: "hook" | "channel" } | null> {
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
    const sent = await rest.post<{ id: Snowflake }>(`/channels/${target.channel}/messages`, {
      body: { ...body, ...(first && target.kind === "reply" && target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}) },
    });
    return { id: sent.id, via: "channel" };
  }
}
