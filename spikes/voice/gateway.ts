/**
 * The least of a Discord gateway session a voice connection needs, over Node's built-in WebSocket (as
 * src/discord/gateway.ts): IDENTIFY with GUILDS and GUILD_VOICE_STATES, heartbeat, and an adapter for @discordjs/voice
 * that sends its OP 4 (voice state update) on this session and hands it this bot's VOICE_STATE_UPDATE and the
 * guild's VOICE_SERVER_UPDATE. That adapter is the one piece product code needs on our own gateway (gateway.ts's
 * Shard would expose a `send` and route the two dispatches); everything after it is @discordjs/voice's.
 *
 * Spike only: one shard ([0, 1]), no resume, no reconnect. A bot in few servers (a test app) needs no more.
 */

import type { DiscordGatewayAdapterCreator, DiscordGatewayAdapterLibraryMethods } from "@discordjs/voice";

const GUILDS = 1 << 0;
const GUILD_VOICE_STATES = 1 << 7;

interface Payload { op: number; d?: any; s?: number | null; t?: string | null }

export class MiniGateway {
  userId = "";
  readonly #token: string;
  readonly #log: (line: string) => void;
  #ws: WebSocket | null = null;
  #seq: number | null = null;
  #beat: NodeJS.Timeout | null = null;
  readonly #guilds = new Set<string>();
  readonly #guildWaiters = new Map<string, Array<() => void>>();
  readonly #adapters = new Map<string, DiscordGatewayAdapterLibraryMethods>();

  constructor(token: string, log: (line: string) => void = () => {}) {
    this.#token = token;
    this.#log = log;
  }

  /** Connected and identified; resolves on READY. */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");
      this.#ws = ws;
      ws.addEventListener("message", (event) => {
        const payload = JSON.parse(String(event.data)) as Payload;
        if (payload.s != null) this.#seq = payload.s;
        switch (payload.op) {
          case 10: {
            const interval = payload.d.heartbeat_interval as number;
            this.#beat = setInterval(() => this.#send({ op: 1, d: this.#seq }), interval);
            this.#send({ op: 2, d: { token: this.#token, intents: GUILDS | GUILD_VOICE_STATES, properties: { os: "linux", browser: "camel-voice-spike", device: "camel-voice-spike" } } });
            break;
          }
          case 7: case 9:
            this.#log(`gateway asked to ${payload.op === 7 ? "reconnect" : "re-identify (invalid session)"}: the spike doesn't; rerun it`);
            break;
          case 0: this.#dispatch(payload.t!, payload.d, resolve); break;
        }
      });
      ws.addEventListener("close", (event) => {
        if (this.#beat) clearInterval(this.#beat);
        for (const adapter of this.#adapters.values()) adapter.destroy();
        this.#log(`gateway closed ${event.code} ${event.reason}`);
        if (!this.userId) reject(new Error(`gateway closed before READY: ${event.code} ${event.reason} (4004: bad token)`));
      });
      ws.addEventListener("error", () => { /* close follows */ });
    });
  }

  #dispatch(type: string, data: any, ready: () => void) {
    if (type === "READY") {
      this.userId = data.user.id;
      this.#log(`gateway READY as ${data.user.username} (${data.user.id})`);
      ready();
    } else if (type === "GUILD_CREATE") {
      this.#guilds.add(data.id);
      for (const resolve of this.#guildWaiters.get(data.id) ?? []) resolve();
      this.#guildWaiters.delete(data.id);
    } else if (type === "VOICE_STATE_UPDATE") {
      if (data.user_id === this.userId) this.#adapters.get(data.guild_id)?.onVoiceStateUpdate(data);
    } else if (type === "VOICE_SERVER_UPDATE") {
      this.#adapters.get(data.guild_id)?.onVoiceServerUpdate(data);
    }
  }

  /** Resolves once the guild is available on this session (its GUILD_CREATE): OP 4 for it is refused before. */
  guild(id: string, timeoutMs = 15_000): Promise<void> {
    if (this.#guilds.has(id)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`guild ${id} never arrived: is the bot in that server?`)), timeoutMs);
      const list = this.#guildWaiters.get(id) ?? [];
      list.push(() => { clearTimeout(timer); resolve(); });
      this.#guildWaiters.set(id, list);
    });
  }

  /** For joinVoiceChannel's `adapterCreator`. */
  adapter(guildId: string): DiscordGatewayAdapterCreator {
    return (methods) => {
      this.#adapters.set(guildId, methods);
      return {
        sendPayload: (payload) => this.#send(payload),
        destroy: () => { this.#adapters.delete(guildId); },
      };
    };
  }

  #send(payload: Payload): boolean {
    if (this.#ws?.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(JSON.stringify(payload));
    return true;
  }

  close() {
    if (this.#beat) clearInterval(this.#beat);
    this.#ws?.close(1000);
  }
}

/**
 * @discordjs/voice's debug line, safe to log, or null: state dumps are dropped, and the voice token, session id and
 * secret key in payloads (`>> {...}`, `<< {...}`) are redacted; anything still naming a secret is dropped.
 */
export function safeDebug(line: string): string | null {
  if (/state change/i.test(line)) return null;
  const redacted = line.replace(/"(secret_?key|secretKey|token|session_?id|sessionId)"\s*:\s*(\[[^\]]*\]|\{[^}]*\}|"[^"]*"|\d+)/gi, '"$1":"[redacted]"');
  return /secret|token/i.test(redacted.replace(/"(secret_?key|secretKey|token)":"\[redacted\]"/gi, "")) ? null : redacted;
}
