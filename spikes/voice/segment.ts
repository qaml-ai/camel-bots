/**
 * One speaker's packets → utterances. Two ways an utterance ends, because senders differ:
 *
 * - A person's Discord client stops sending when they go quiet (voice activity or push-to-talk, after a few 3-byte
 *   silence frames), so a gap in packets ends it: the receive stream's AfterSilence end, `end("gap")`.
 * - A sender that keeps sending (a bot playing a file, whose pauses are encoded silence; a client set to transmit
 *   always, or whose sensitivity lets room noise through) never leaves a gap, so `silenceMs` of quiet packets ends it
 *   too: each packet is decoded (libopus in WebAssembly, 16 kHz mono: ~1.2 ms of CPU per second of audio) for its
 *   level, and one under `quietDb` is quiet. Packet size can't tell: the fixture's encoded silence is 43-50 bytes,
 *   speech 60-150.
 *
 * Quiet is trimmed (at most `padMs` kept on each side), so what is transcribed, and billed, is the speech; an
 * utterance with under `minMs` of speech is dropped; one longer than `maxMs` is cut there and goes on in the next.
 */

import OpusScript from "opusscript";
import { packetSamples } from "./audio.ts";

export interface Segment {
  packets: Buffer[];
  /** Milliseconds above `quietDb`. */
  speechMs: number;
  /** All of its packets, quiet padding included. */
  ms: number;
  ended: "gap" | "quiet" | "max" | "error";
  /** When its last loud packet came (Date.now()), for latency. */
  lastLoudAt: number;
}

export interface SegmenterOptions {
  silenceMs?: number;
  minMs?: number;
  maxMs?: number;
  quietDb?: number;
  padMs?: number;
  onSegment: (segment: Segment) => void;
}

export class Segmenter {
  readonly #silenceMs: number;
  readonly #minMs: number;
  readonly #maxMs: number;
  readonly #quietDb: number;
  readonly #padMs: number;
  readonly #onSegment: (segment: Segment) => void;
  readonly #decoder = new OpusScript(16_000, 1, OpusScript.Application.VOIP);
  /** Packets with their length and loudness; before the first loud one, only the last padMs of quiet. */
  #held: Array<{ packet: Buffer; ms: number; loud: boolean }> = [];
  #heldMs = 0;
  #speechMs = 0;
  #quietMs = 0;
  #lastLoudAt = 0;

  constructor(options: SegmenterOptions) {
    this.#silenceMs = options.silenceMs ?? 800;
    this.#minMs = options.minMs ?? 300;
    this.#maxMs = options.maxMs ?? 30_000;
    this.#quietDb = options.quietDb ?? -45;
    this.#padMs = options.padMs ?? 200;
    this.#onSegment = options.onSegment;
  }

  /** dBFS of a packet (RMS of its decoded samples); -Infinity for digital silence or an undecodable packet. */
  level(packet: Buffer): number {
    let pcm: Buffer;
    try { pcm = this.#decoder.decode(packet); } catch { return -Infinity; }
    let sum = 0;
    const samples = pcm.length / 2;
    for (let i = 0; i < samples; i++) { const s = pcm.readInt16LE(i * 2); sum += s * s; }
    return samples ? 20 * Math.log10(Math.sqrt(sum / samples) / 32768) : -Infinity;
  }

  push(packet: Buffer, now = Date.now()): void {
    const ms = packetSamples(packet) / 48;
    const loud = this.level(packet) > this.#quietDb;
    this.#held.push({ packet, ms, loud });
    this.#heldMs += ms;
    if (loud) {
      this.#speechMs += ms;
      this.#quietMs = 0;
      this.#lastLoudAt = now;
    } else {
      this.#quietMs += ms;
      if (this.#speechMs === 0) this.#trimFront();
      else if (this.#quietMs >= this.#silenceMs) return this.end("quiet");
    }
    if (this.#heldMs >= this.#maxMs) this.end("max");
  }

  /** The utterance so far ends (a gap in packets, the stream broke, or quiet/max from push). */
  end(ended: Segment["ended"]): void {
    // Trailing quiet beyond padMs isn't speech: not sent, not billed.
    let trailing = this.#quietMs;
    while (trailing > this.#padMs && this.#held.length && !this.#held.at(-1)!.loud) trailing -= this.#held.pop()!.ms;
    const held = this.#held;
    const speechMs = this.#speechMs;
    this.#held = [];
    this.#heldMs = 0;
    this.#speechMs = 0;
    this.#quietMs = 0;
    if (speechMs < this.#minMs) return;
    this.#onSegment({ packets: held.map((entry) => entry.packet), speechMs, ms: held.reduce((sum, entry) => sum + entry.ms, 0), ended, lastLoudAt: this.#lastLoudAt });
  }

  #trimFront() {
    while (this.#heldMs > this.#padMs && this.#held.length > 1) this.#heldMs -= this.#held.shift()!.ms;
  }

  delete() { this.#decoder.delete(); }
}
