export type VoiceCredentials = {
  guildId: string; channelId: string; userId: string; sessionId: string;
  /** The voice server, host[:port] as Discord gives it; null while Discord moves the call (wait for the next). */
  endpoint: string | null;
  token: string;
};

/** What a connection reports to the session that holds it. */
export interface VoiceHandlers {
  /** Connected and receiving (again, after a reconnect). */
  ready(): void;
  /** Discord announced a speaker through its voice gateway. */
  speaking?(speaker: string): void;
  /**
   * One Opus packet of `speaker`'s audio, in order. `lost`: packets missing just before it (the transport's jitter
   * buffer gave up on them), which the segmenter conceals.
   */
  packet(speaker: string, packet: Uint8Array, lost?: number): void;
  /** `speaker`'s audio stream broke (a packet that would not decrypt): what came of it so far ends there. */
  broken(speaker: string): void;
  /** A packet of the bot's own speech went out (as the listener gets it, in time): a recording keeps it. */
  played?(packet: Uint8Array): void;
  /**
   * The connection cannot go on with these credentials: the bot was disconnected from the channel (`kicked`: removed,
   * moved, the channel deleted) or Discord no longer takes the session (`credentials`). New ones may come (`update`).
   */
  lost(reason: "kicked" | "credentials" | "error", detail?: string): void;
  /** Structured transport diagnostics: never audio, tokens or session ids. */
  diagnostic(event: string, fields: Record<string, unknown>): void;
}
export interface VoiceConnection {
  /** Discord moved the call (a new endpoint and token, or channel): reconnect with these. */
  update(credentials: VoiceCredentials): void;
  /** The other users in the call now, when the connection knows; undefined until it does. */
  others(): string[] | undefined;
  /**
   * Play speech (20 ms Opus packets at 48 kHz stereo); a transport that cannot speak has none. `expectedMs`: about how
   * long it is (from its text), so playback can start as soon as what is buffered will last.
   */
  play?(packets: AsyncIterable<Uint8Array>, started: () => void, expectedMs?: number): Playback;
  /** A session's event, for a transport whose far end shows them (a browser call's page). */
  notify?(event: Record<string, unknown>): void;
  /** What it holds now, counted (streams, packets held, SSRCs tracked): a media worker's memory report names them. */
  sizes?(): Record<string, number>;
  /**
   * Close the connection. `handoff`: another node takes the call next, with the same credentials, so the voice
   * service must not end its session (Discord's ends one whose socket closes normally: 4006 for the next node).
   */
  close(how?: "handoff" | "end"): void;
}
/** A voice service's connections (src/voice-discord.ts). */
export interface VoiceTransport {
  connect(credentials: VoiceCredentials, handlers: VoiceHandlers): VoiceConnection;
  /** Whether its connections can play speech (`play`). */
  speaks?: boolean;
}

export interface Playback {
  done: Promise<"done" | "stopped" | "error">; stop(): void;
  /** Hold the packets (the listener hears silence) until `resume`, where it left off: a player that cannot, has none. */
  pause?(): void; resume?(): void;
  /** Packets sent, the time spent waiting for the next packet (speech still being made), and time held back by why. */
  stats?(): { packets: number; startMs: number; waitedMs: number; gapMs: number; heldMs: Record<string, number> };
}
/**
 * Where speech plays: a session's media (src/voice/media.ts). `pcm` is the speech as it is made (24 kHz mono 16-bit),
 * which the media encodes; `started` is called as its first packet goes out.
 */
export interface Player { play(pcm: AsyncIterable<Uint8Array>, started: () => void, expectedMs?: number, options?: PlayOptions): Playback }
/**
 * `music`: audio the bot plays (src/voice/jukebox.ts) rather than speech. Barge-in leaves it be (people talk over
 * music), and the bot's speech holds it instead (the jukebox's `duck`).
 */
export type PlayOptions = { music?: boolean };
