export type PeerEvent = {
  type: string; item_id?: string; response_id?: string; audio_start_ms?: number; audio_end_ms?: number;
  startedAt?: number; endedAt?: number;
  transcript?: string; delta?: string; response?: { id?: string; status?: string };
};

export interface Peer {
  sendAudio(pcm24k: Uint8Array): void;
  note(text: string): void;
  prompt(instructions: string): void;
  cancel?(): void;
  close(): void | Promise<void>;
}
