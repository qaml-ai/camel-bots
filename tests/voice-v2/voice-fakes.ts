import { Opus } from "../../src/app/voice-v2/media/opus.ts";
import type { VoiceConnection, VoiceCredentials, VoiceHandlers, VoiceTransport } from "../../src/app/voice-v2/media/contracts.ts";

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The agent voiceCluster's tenants own. */
export const AGENT = `client_${"a".repeat(40)}`;

export async function until<V>(check: () => V | Promise<V>, what: string, timeoutMs = 10_000): Promise<Exclude<V, false | 0 | "" | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<V, false | 0 | "" | null | undefined>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** A connection the fake transport made: what it was given, and the handlers a test drives it through. */
export type FakeConnection = {
  credentials: VoiceCredentials; handlers: VoiceHandlers; updates: VoiceCredentials[]; closed: boolean;
  /** The other users in the call, as the connection reports them (undefined: not known yet). */
  others?: string[];
  /** Speech it played: each playback's packets, as they went out (20 ms apart, as a player sends them). */
  played: Uint8Array[][];
  /** Whether a playback is going now, and whether it is paused (barge-in deciding). */
  playing: boolean;
  paused: boolean;
};

/** A voice transport for tests: connections are records; nothing goes over the network. Playback sends a packet each `playEveryMs`. */
export function fakeTransport(playEveryMs = 2) {
  const connections: FakeConnection[] = [];
  const transport: VoiceTransport = {
    connect(credentials, handlers): VoiceConnection {
      const connection: FakeConnection = { credentials, handlers, updates: [], closed: false, played: [], playing: false, paused: false };
      connections.push(connection);
      return {
        update: next => { connection.updates.push(next); connection.credentials = next; },
        others: () => connection.others,
        close: () => { connection.closed = true; },
        play(packets, started) {
          const out: Uint8Array[] = [];
          connection.played.push(out);
          connection.playing = true;
          let stopped = false, paused = false;
          const done = (async () => {
            try {
              for await (const packet of packets) {
                while (paused && !stopped && !connection.closed) await sleep(playEveryMs);
                if (stopped || connection.closed) break;
                if (!out.length) started();
                out.push(packet);
                await sleep(playEveryMs);
              }
              return stopped ? "stopped" as const : "done" as const;
            } catch { return stopped ? "stopped" as const : "error" as const; }
            finally { connection.playing = false; connection.paused = false; }
          })();
          return {
            done, stop: () => { stopped = true; },
            pause: () => { paused = true; connection.paused = true; }, resume: () => { paused = false; connection.paused = false; },
          };
        },
      };
    },
    speaks: true,
  };
  return { transport, connections, open: () => connections.filter(connection => !connection.closed) };
}

/** An Opus packet's shape as Discord sends one, for transports that pass bytes on: TOC 0x78 (20 ms), its payload `fill`. */
export const opusPacket = (fill = 1) => Uint8Array.from([0x78, ...Array.from({ length: 40 }, () => fill)]);

/** Real Opus packets (48 kHz stereo, 20 ms): `loud` a 440 Hz tone at about -13 dBFS, else digital silence (encoded). */
const encoded = (() => {
  const encoder = new Opus(48_000, 2, "audio");
  const frame = (amplitude: number) => {
    const pcm = Buffer.alloc(960 * 2 * 2);
    for (let i = 0; i < 960; i++) {
      const sample = Math.round(amplitude * 32_767 * Math.sin(2 * Math.PI * 440 * i / 48_000));
      pcm.writeInt16LE(sample, i * 4);
      pcm.writeInt16LE(sample, i * 4 + 2);
    }
    return pcm;
  };
  const loud = Array.from({ length: 10 }, () => new Uint8Array(encoder.encode(frame(0.3), 960)));
  const quiet = Array.from({ length: 10 }, () => new Uint8Array(encoder.encode(frame(0), 960)));
  encoder.delete();
  return { loud, quiet };
})();
/** Speech: a loud packet (the nth of a few, as an encoder makes them in a row). */
export const speechPacket = (index = 0) => encoded.loud[index % encoded.loud.length];
/** Encoded silence: what a sender that never stops sends in its pauses. */
export const quietPacket = (index = 0) => encoded.quiet[index % encoded.quiet.length];
/** `seconds` of speech, packet by packet, into a connection from `speaker`. */
export function speak(connection: FakeConnection, speaker: string, seconds: number) {
  for (let index = 0; index < Math.round(seconds * 50); index++) connection.handlers.packet(speaker, speechPacket(index));
}

let counter = 0;
/** A create request's `discord`, as Discord's two dispatches would give it. */
export function discordGrant(overrides: Partial<VoiceCredentials> = {}) {
  counter++;
  return {
    guildId: "100000000000000001", channelId: "200000000000000002", userId: "300000000000000003",
    sessionId: `session${counter}`, endpoint: "c-test-1.discord.media:443", token: `token-${counter}`, ...overrides,
  };
}

