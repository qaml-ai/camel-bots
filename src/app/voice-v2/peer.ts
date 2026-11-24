export type PeerEvent = {
  type: string; item_id?: string; response_id?: string; audio_start_ms?: number; audio_end_ms?: number;
  startedAt?: number; endedAt?: number;
  transcript?: string; delta?: string;
  response?: {
    id?: string;
    status?: string;
    status_details?: {
      type?: string;
      reason?: string;
      error?: { type?: string; code?: string; message?: string };
    };
  };
  error?: { type?: string; code?: string; message?: string; param?: string; event_id?: string };
};

export interface Peer {
  sendAudio(pcm24k: Uint8Array): void;
  note(text: string): void;
  prompt(instructions: string): void;
  cancel?(): void;
  close(): void | Promise<void>;
}
